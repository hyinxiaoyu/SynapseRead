//! Sparse-checkpoint windowed reader and streaming search for multi-GB text files.
//!
//! Files up to [`LARGE_TEXT_THRESHOLD_BYTES`] use the existing streaming `TxtTextModel`
//! path. Larger files are indexed once in Rust with a sparse checkpoint every
//! [`TEXT_WINDOW_CHECKPOINT_STRIDE`] virtual rows (~437 KiB for a 2.1 GiB file),
//! then read and searched in bounded windows without retaining the file in JS memory.
//! All anchors remain source-file byte offsets (`docs/adr/0002-txt-anchor-drift.md`).

use std::collections::{HashMap, VecDeque};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

use serde::Serialize;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::db::SourceVerificationCache;
use crate::domain::{AnchorLocation, DocumentSourceState, DocumentSourceStatus};
use crate::fs_reader::{
    DEFAULT_CHUNK_BYTES, DecoderRegistry, FileFingerprint, SourceSpan, TextChunk,
    stream_text_from_offset,
};
use crate::text_search_unicode::{
    is_case_ignorable, is_cased, is_combining_mark, is_search_word_char, nfc_normalize,
    strip_latin_accent,
};
use crate::{CoreError, CoreResult};

/// Files larger than 32 MiB use the sparse-indexed windowed TXT reader.
pub const LARGE_TEXT_THRESHOLD_BYTES: u64 = 32 * 1024 * 1024;
/// Record one byte/line checkpoint every 1,024 virtual rows.
pub const TEXT_WINDOW_CHECKPOINT_STRIDE: u64 = 1024;
/// Must match `MAX_ROW_UNITS` in `apps/desktop/src/features/reader/txt/textModel.ts`.
pub const MAX_ROW_UNITS: usize = 4096;
const INDEX_CHUNK_BYTES: usize = 256 * 1024;
const SEARCH_CHUNK_BYTES: usize = INDEX_CHUNK_BYTES;
const MAX_HEADINGS: usize = 10_000;
const MAX_TOC_KEYS: usize = 65_536;
const MAX_HEADING_CHARS: usize = 72;
const MAX_CAPS_HEADING_CHARS: usize = 48;
const MAX_HEADING_BUF_BYTES: usize = 256;
pub const DEFAULT_MAX_SEARCH_MATCHES: usize = 2_000;
pub const MAX_READ_SLICE_BYTES: u64 = 64 * 1024;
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
    pub match_diacritics: bool,
    pub max_matches: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextWindowSearchResult {
    pub matches: Vec<TextWindowSearchMatch>,
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct FileVersion {
    len: u64,
    modified: Option<SystemTime>,
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
    #[cfg(unix)]
    ctime: i64,
    #[cfg(unix)]
    ctime_nsec: i64,
    #[cfg(windows)]
    creation_time: u64,
    #[cfg(windows)]
    last_write_time: u64,
}

impl FileVersion {
    fn from_metadata(meta: &std::fs::Metadata) -> CoreResult<Self> {
        if !meta.is_file() {
            return Err(CoreError::SourceChanged(
                "source path is no longer a regular file".into(),
            ));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            Ok(Self {
                len: meta.len(),
                modified: meta.modified().ok(),
                dev: meta.dev(),
                ino: meta.ino(),
                ctime: meta.ctime(),
                ctime_nsec: meta.ctime_nsec(),
            })
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            Ok(Self {
                len: meta.len(),
                modified: meta.modified().ok(),
                creation_time: meta.creation_time(),
                last_write_time: meta.last_write_time(),
            })
        }
        #[cfg(not(any(unix, windows)))]
        {
            Ok(Self {
                len: meta.len(),
                modified: meta.modified().ok(),
            })
        }
    }

    fn from_file(file: &File) -> CoreResult<Self> {
        let meta = file.metadata().map_err(map_missing_as_source_changed)?;
        Self::from_metadata(&meta)
    }

    fn from_path(path: &Path) -> CoreResult<Self> {
        let meta = std::fs::metadata(path).map_err(map_missing_as_source_changed)?;
        Self::from_metadata(&meta)
    }
}

fn map_missing_as_source_changed(err: std::io::Error) -> CoreError {
    if err.kind() == std::io::ErrorKind::NotFound {
        CoreError::SourceChanged("source file is missing or was replaced".into())
    } else {
        CoreError::Io(err)
    }
}

fn open_verified_session_file(path: &Path, expected: &FileVersion) -> CoreResult<File> {
    let file = File::open(path).map_err(map_missing_as_source_changed)?;
    verify_session_file_unchanged(&file, path, expected)?;
    Ok(file)
}

fn verify_session_file_unchanged(
    file: &File,
    path: &Path,
    expected: &FileVersion,
) -> CoreResult<()> {
    let fd_version = FileVersion::from_file(file)?;
    if &fd_version != expected {
        return Err(CoreError::SourceChanged(
            "source file was modified since session was indexed".into(),
        ));
    }
    let path_version = FileVersion::from_path(path)?;
    if &path_version != expected {
        return Err(CoreError::SourceChanged(
            "source file at path was replaced since session was indexed".into(),
        ));
    }
    Ok(())
}

struct HashingReader<R> {
    inner: R,
    hasher: Sha256,
}

impl<R> HashingReader<R> {
    fn new(inner: R) -> Self {
        Self {
            inner,
            hasher: Sha256::new(),
        }
    }

    fn finalize(self) -> [u8; 32] {
        self.hasher.finalize().into()
    }
}

impl<R: Read> Read for HashingReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.inner.read(buf)?;
        if n > 0 {
            self.hasher.update(&buf[..n]);
        }
        Ok(n)
    }
}

fn format_sha256_hex(digest: &[u8; 32]) -> String {
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        hex.push_str(&format!("{byte:02x}"));
    }
    hex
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
    version: FileVersion,
    content_sha256: [u8; 32],
    total_bytes: u64,
    total_rows: u64,
    checkpoints: Vec<RowCheckpoint>,
}

/// Expected source hash plus session cache populated from a windowed TXT's
/// single indexing pass so subsequent verification checks skip re-hashing (#218).
#[derive(Debug, Clone, Copy)]
pub struct TextWindowOpenVerification<'a> {
    pub document_id: &'a str,
    pub expected_file_hash: &'a str,
    pub cache: &'a SourceVerificationCache,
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
        self.open_session_with_expected_hash(
            path,
            requested_encoding,
            None,
            decoders,
            threshold_bytes,
            cancelled,
        )
    }

    /// Same as [`Self::open_session`], optionally verifying the indexed file's
    /// SHA-256 against `expected_file_hash` before returning the session.
    pub fn open_session_with_expected_hash(
        &self,
        path: &Path,
        requested_encoding: Option<&str>,
        expected_file_hash: Option<&str>,
        decoders: &DecoderRegistry,
        threshold_bytes: u64,
        cancelled: &AtomicBool,
    ) -> CoreResult<Option<TextWindowSessionInfo>> {
        self.open_session_inner(
            path,
            requested_encoding,
            expected_file_hash,
            None,
            decoders,
            threshold_bytes,
            cancelled,
        )
    }

    /// Same as [`Self::open_session_with_expected_hash`], also populating
    /// `verification.cache` with the indexed file's SHA-256 and fingerprint so
    /// subsequent source-verification calls reuse this pass instead of hashing
    /// the file again (#218).
    pub fn open_session_verified(
        &self,
        path: &Path,
        requested_encoding: Option<&str>,
        verification: TextWindowOpenVerification<'_>,
        decoders: &DecoderRegistry,
        threshold_bytes: u64,
        cancelled: &AtomicBool,
    ) -> CoreResult<Option<TextWindowSessionInfo>> {
        self.open_session_inner(
            path,
            requested_encoding,
            Some(verification.expected_file_hash),
            Some((verification.cache, verification.document_id)),
            decoders,
            threshold_bytes,
            cancelled,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn open_session_inner(
        &self,
        path: &Path,
        requested_encoding: Option<&str>,
        expected_file_hash: Option<&str>,
        verification_cache: Option<(&SourceVerificationCache, &str)>,
        decoders: &DecoderRegistry,
        threshold_bytes: u64,
        cancelled: &AtomicBool,
    ) -> CoreResult<Option<TextWindowSessionInfo>> {
        if cancelled.load(Ordering::Acquire) {
            return Err(CoreError::StreamCancelled);
        }
        let hashed_at = SystemTime::now();
        let mut file = File::open(path)?;
        let pre_meta = file.metadata().map_err(map_missing_as_source_changed)?;
        let pre_version = FileVersion::from_metadata(&pre_meta)?;
        let pre_fingerprint = FileFingerprint::from_metadata(&pre_meta);
        let mut head = [0_u8; 4096];
        let mut head_len = 0_usize;
        while head_len < head.len() {
            match file.read(&mut head[head_len..]) {
                Ok(0) => break,
                Ok(n) => head_len += n,
                Err(err) if err.kind() == std::io::ErrorKind::Interrupted => {}
                Err(err) => return Err(err.into()),
            }
        }
        // Always validate the requested encoding even for small files.
        let _ = decoders.resolve(requested_encoding, &head[..head_len])?;

        if pre_version.len <= threshold_bytes {
            return Ok(None);
        }

        // Register this windowed TXT indexing pass as the in-flight verification
        // leader (taking over from any ordinary verify already reading this version)
        // so concurrent checks reuse this single indexing pass (#218).
        let in_flight_guard = match (verification_cache, expected_file_hash) {
            (Some((cache, document_id)), Some(expected)) => {
                cache.takeover_or_begin_external_leader(document_id, path, expected)
            }
            _ => None,
        };

        file.seek(SeekFrom::Start(0))?;
        let indexed = index_text_file(
            path,
            &mut file,
            pre_version.clone(),
            requested_encoding,
            decoders,
            cancelled,
        )?;
        verify_session_file_unchanged(&file, path, &pre_version)?;
        let actual_hash = format_sha256_hex(&indexed.session.content_sha256);
        if let Some((cache, document_id)) = verification_cache
            && let Ok(after_meta) = file.metadata()
            && after_meta.is_file()
            && let Ok(path_fingerprint) = FileFingerprint::from_path(path)
        {
            let after_fingerprint = FileFingerprint::from_metadata(&after_meta);
            if pre_fingerprint == after_fingerprint && after_fingerprint == path_fingerprint {
                cache.record(
                    document_id,
                    path,
                    after_fingerprint.clone(),
                    &actual_hash,
                    hashed_at,
                );
                if let (Some(guard), Some(expected)) = (in_flight_guard, expected_file_hash) {
                    let state = if actual_hash == expected {
                        DocumentSourceState::Ok
                    } else {
                        DocumentSourceState::Changed
                    };
                    guard.complete(DocumentSourceStatus {
                        document_id: document_id.to_owned(),
                        state,
                        current_file_hash: Some(actual_hash.clone()),
                        file_size_bytes: Some(after_fingerprint.len),
                    });
                }
            }
        }
        if let Some(expected) = expected_file_hash
            && actual_hash != expected
        {
            return Err(CoreError::SourceChanged(
                "source file hash does not match registered document".into(),
            ));
        }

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
    file: &mut File,
    version: FileVersion,
    requested_encoding: Option<&str>,
    decoders: &DecoderRegistry,
    cancelled: &AtomicBool,
) -> CoreResult<IndexedOutput> {
    let mut reader = HashingReader::new(file);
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
                      overflow_ctx: &TocOverflowContext<'_>,
                      row_index: &mut u64,
                      line_index: &mut u64,
                      row_start_byte: &mut u64,
                      row_units: &mut usize,
                      current_line_is_whole: &mut bool,
                      heading_buf: &mut String,
                      heading_overflow: &mut bool,
                      next_byte: u64,
                      ended_by_newline: bool|
     -> CoreResult<()> {
        if ended_by_newline {
            if *current_line_is_whole && !*heading_overflow {
                let candidate = heading_buf.strip_suffix('\r').unwrap_or(heading_buf);
                scanner.push_with_context(
                    *row_index,
                    *row_start_byte,
                    candidate,
                    Some(overflow_ctx),
                )?;
            } else {
                // Overflowed paragraphs and wrapped tails are prose, never blank lines (#224).
                scanner.push_prose_with_context(Some(overflow_ctx))?;
            }
            *row_index += 1;
            *line_index += 1;
            *row_start_byte = next_byte;
            *row_units = 0;
            *current_line_is_whole = true;
            heading_buf.clear();
            *heading_overflow = false;
            push_checkpoint(checkpoints, *row_index, *row_start_byte, *line_index);
        } else {
            // A row split at MAX_ROW_UNITS is always prose, never a blank line (#224).
            scanner.push_prose_with_context(Some(overflow_ctx))?;
            *row_index += 1;
            *row_start_byte = next_byte;
            *row_units = 0;
            *current_line_is_whole = false;
            heading_buf.clear();
            *heading_overflow = true;
            push_checkpoint(checkpoints, *row_index, *row_start_byte, *line_index);
        }
        Ok(())
    };

    stream_text_from_offset(
        &mut reader,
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
            let overflow_ctx = TocOverflowContext {
                path,
                encoding: if encoding_label.is_empty() {
                    requested_encoding
                } else {
                    Some(encoding_label.as_str())
                },
                decoders,
                cancelled,
            };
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
                            if heading_buf.len() + seg_len <= MAX_HEADING_BUF_BYTES {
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
                                &overflow_ctx,
                                &mut row_index,
                                &mut line_index,
                                &mut row_start_byte,
                                &mut row_units,
                                &mut current_line_is_whole,
                                &mut heading_buf,
                                &mut heading_overflow,
                                next_byte,
                                true,
                            )?;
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
                            &overflow_ctx,
                            &mut row_index,
                            &mut line_index,
                            &mut row_start_byte,
                            &mut row_units,
                            &mut current_line_is_whole,
                            &mut heading_buf,
                            &mut heading_overflow,
                            split_byte,
                            false,
                        )?;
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
                            &overflow_ctx,
                            &mut row_index,
                            &mut line_index,
                            &mut row_start_byte,
                            &mut row_units,
                            &mut current_line_is_whole,
                            &mut heading_buf,
                            &mut heading_overflow,
                            next_byte,
                            true,
                        )?;
                        continue;
                    }
                    let ch_units = ch.len_utf16();
                    if row_units + ch_units > MAX_ROW_UNITS {
                        finish_row(
                            &mut checkpoints,
                            &mut scanner,
                            &overflow_ctx,
                            &mut row_index,
                            &mut line_index,
                            &mut row_start_byte,
                            &mut row_units,
                            &mut current_line_is_whole,
                            &mut heading_buf,
                            &mut heading_overflow,
                            ch_byte,
                            false,
                        )?;
                    }
                    if !heading_overflow {
                        if heading_buf.len() + ch.len_utf8() <= MAX_HEADING_BUF_BYTES {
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
                if current_line_is_whole && !heading_overflow {
                    let candidate = heading_buf.strip_suffix('\r').unwrap_or(&heading_buf);
                    scanner.push_with_context(
                        row_index,
                        row_start_byte,
                        candidate,
                        Some(&overflow_ctx),
                    )?;
                } else {
                    scanner.push_prose_with_context(Some(&overflow_ctx))?;
                }
            }
            Ok(())
        },
    )?;

    if cancelled.load(Ordering::Acquire) {
        return Err(CoreError::StreamCancelled);
    }

    let content_sha256 = reader.finalize();
    let finish_overflow_ctx = TocOverflowContext {
        path,
        encoding: if encoding_label.is_empty() {
            requested_encoding
        } else {
            Some(encoding_label.as_str())
        },
        decoders,
        cancelled,
    };
    scanner.finish_with_context(Some(&finish_overflow_ctx))?;
    if cancelled.load(Ordering::Acquire) {
        return Err(CoreError::StreamCancelled);
    }
    let total_rows = row_index + 1;
    let total_lines = line_index + 1;

    Ok(IndexedOutput {
        session: IndexedTextSession {
            path: path.to_path_buf(),
            requested_encoding: requested_encoding.map(str::to_owned),
            version,
            content_sha256,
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
    let mut file = open_verified_session_file(&session.path, &session.version)?;
    if session.total_rows == 0 || row_count == 0 || start_row >= session.total_rows {
        verify_session_file_unchanged(&file, &session.path, &session.version)?;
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

    let stream_res = stream_text_from_offset(
        &file,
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
    );

    verify_session_file_unchanged(&file, &session.path, &session.version)?;
    stream_res?;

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

#[derive(Clone, Copy, PartialEq, Eq)]
enum Rounding {
    Down,
    Up,
}

fn chunk_utf8_offset_for_byte(chunk: &TextChunk, target_byte: u64, rounding: Rounding) -> usize {
    let mut cursor = SpanCursor::new(chunk);
    let mut previous = 0_usize;
    for (utf8_off, _) in chunk.text.char_indices() {
        let offset = cursor.source_offset_before(utf8_off);
        if offset == target_byte {
            return utf8_off;
        }
        if offset > target_byte {
            return match rounding {
                Rounding::Down => previous,
                Rounding::Up => utf8_off,
            };
        }
        previous = utf8_off;
    }
    let end_offset = cursor.source_offset_before(chunk.text.len());
    if target_byte < end_offset {
        match rounding {
            Rounding::Down => previous,
            Rounding::Up => chunk.text.len(),
        }
    } else {
        chunk.text.len()
    }
}

fn read_session_byte_slice(
    session: &IndexedTextSession,
    decoders: &DecoderRegistry,
    start_byte: u64,
    end_byte: u64,
) -> CoreResult<String> {
    let mut file = open_verified_session_file(&session.path, &session.version)?;
    if start_byte > end_byte || end_byte > session.total_bytes {
        return Err(CoreError::InvalidAnchor(format!(
            "byte slice {start_byte}..{end_byte} is out of bounds (total {})",
            session.total_bytes
        )));
    }
    let requested = end_byte - start_byte;
    if requested > MAX_READ_SLICE_BYTES {
        return Err(CoreError::TextSliceLimitExceeded {
            requested,
            max: MAX_READ_SLICE_BYTES,
        });
    }
    if requested == 0 {
        verify_session_file_unchanged(&file, &session.path, &session.version)?;
        return Ok(String::new());
    }

    let cp_idx = session
        .checkpoints
        .partition_point(|cp| cp.byte_offset <= start_byte)
        .saturating_sub(1);
    let cp = session
        .checkpoints
        .get(cp_idx)
        .copied()
        .unwrap_or(RowCheckpoint {
            byte_offset: 0,
            line_index: 0,
        });
    file.seek(SeekFrom::Start(cp.byte_offset))?;

    let never_cancelled = AtomicBool::new(false);
    let mut out = String::new();
    let stream_res = stream_text_from_offset(
        &file,
        session.requested_encoding.as_deref(),
        decoders,
        DEFAULT_CHUNK_BYTES,
        cp.byte_offset,
        cp.line_index,
        cp.byte_offset == 0,
        &never_cancelled,
        |chunk| {
            if chunk.end_byte_offset <= start_byte && !chunk.is_last {
                return Ok(());
            }
            let from = if start_byte <= chunk.start_byte_offset {
                0
            } else {
                chunk_utf8_offset_for_byte(&chunk, start_byte, Rounding::Down)
            };
            let to = if end_byte >= chunk.end_byte_offset {
                chunk.text.len()
            } else {
                chunk_utf8_offset_for_byte(&chunk, end_byte, Rounding::Up)
            };
            if to > from {
                out.push_str(&chunk.text[from..to]);
            }
            if chunk.end_byte_offset >= end_byte {
                return Err(CoreError::StreamCancelled);
            }
            Ok(())
        },
    );

    verify_session_file_unchanged(&file, &session.path, &session.version)?;
    stream_res?;
    Ok(out)
}

fn search_session(
    session: &IndexedTextSession,
    decoders: &DecoderRegistry,
    query: &str,
    options: TextWindowSearchOptions,
    cancelled: &AtomicBool,
) -> CoreResult<TextWindowSearchResult> {
    let file = open_verified_session_file(&session.path, &session.version)?;
    let TextWindowSearchOptions {
        case_sensitive,
        whole_word,
        match_diacritics,
        max_matches,
    } = options;
    let trimmed_query = trim_search_whitespace(query);
    if trimmed_query.is_empty() || max_matches == 0 {
        verify_session_file_unchanged(&file, &session.path, &session.version)?;
        return Ok(TextWindowSearchResult {
            matches: Vec::new(),
            truncated: false,
        });
    }
    if cancelled.load(Ordering::Acquire) {
        return Err(CoreError::StreamCancelled);
    }

    let folded_query = fold_query_text(trimmed_query, case_sensitive, match_diacritics);
    let folded_query = trim_search_whitespace(&folded_query);
    if folded_query.is_empty() {
        verify_session_file_unchanged(&file, &session.path, &session.version)?;
        return Ok(TextWindowSearchResult {
            matches: Vec::new(),
            truncated: false,
        });
    }

    let mut searcher = StreamingSearcher::new(
        folded_query.to_owned(),
        case_sensitive,
        whole_word,
        match_diacritics,
        max_matches,
    );
    let mut reader = HashingReader::new(&file);
    let mut row_index = 0_u64;
    let mut line_index = 0_u64;
    let mut row_units = 0_usize;

    let stream_res = stream_text_from_offset(
        &mut reader,
        session.requested_encoding.as_deref(),
        decoders,
        SEARCH_CHUNK_BYTES,
        0,
        0,
        true,
        cancelled,
        |chunk| {
            if searcher.truncated {
                return Err(CoreError::StreamCancelled);
            }
            if searcher.try_fast_skip_ascii_chunk(
                &chunk,
                &mut row_index,
                &mut line_index,
                &mut row_units,
            ) {
                return Ok(());
            }
            let mut cursor = SpanCursor::new(&chunk);
            for (utf8_off, ch) in chunk.text.char_indices() {
                let ch_start = cursor.source_offset_before(utf8_off);
                let ch_end = cursor.source_offset_after(utf8_off, ch.len_utf8());
                let ch_row = row_index;
                let ch_line = line_index;

                if ch == '\n' {
                    searcher.push_char(ch, ch_start, ch_end, ch_row, ch_line);
                    row_index += 1;
                    line_index += 1;
                    row_units = 0;
                } else {
                    let ch_units = ch.len_utf16();
                    if row_units + ch_units > MAX_ROW_UNITS {
                        row_index += 1;
                        row_units = 0;
                    }
                    searcher.push_char(ch, ch_start, ch_end, row_index, line_index);
                    row_units += ch_units;
                }

                if searcher.should_flush() {
                    searcher.flush_matches(false);
                    if searcher.truncated {
                        return Err(CoreError::StreamCancelled);
                    }
                }
            }
            searcher.flush_matches(false);
            if searcher.truncated {
                return Err(CoreError::StreamCancelled);
            }
            Ok(())
        },
    );

    verify_session_file_unchanged(&file, &session.path, &session.version)?;
    stream_res?;

    if cancelled.load(Ordering::Acquire) {
        return Err(CoreError::StreamCancelled);
    }

    if !searcher.truncated {
        let actual_sha256 = reader.finalize();
        if actual_sha256 != session.content_sha256 {
            return Err(CoreError::SourceChanged(
                "source file content changed during search".into(),
            ));
        }
        searcher.finish();
    }

    Ok(TextWindowSearchResult {
        matches: searcher.matches,
        truncated: searcher.truncated,
    })
}

const SOFT_HYPHEN: char = '\u{00AD}';

fn normalize_search_punctuation(ch: char) -> char {
    match ch {
        '\u{2018}' | '\u{2019}' | '\u{201A}' | '\u{201B}' | '\u{2032}' | '\u{02BC}'
        | '\u{FF07}' | '\u{00B4}' => '\'',
        '\u{201C}' | '\u{201D}' | '\u{201E}' | '\u{201F}' | '\u{2033}' => '"',
        '\u{2010}'..='\u{2015}' | '\u{2212}' | '\u{FE58}' | '\u{FE63}' | '\u{FF0D}' => '-',
        _ => ch,
    }
}

fn is_search_line_break(ch: char) -> bool {
    matches!(ch, '\r' | '\n' | '\u{2028}' | '\u{2029}')
}

/// Matches ECMAScript RegExp `\s` / `String.prototype.trim()` so Rust windowed
/// search agrees with `apps/desktop/src/features/reader/searchText.ts` (notably
/// `U+FEFF` is whitespace in JS but not in Rust `char::is_whitespace`, whereas
/// `U+0085` is whitespace in Rust but not in JS).
#[inline]
fn is_search_whitespace(ch: char) -> bool {
    matches!(
        ch,
        '\t' | '\n' | '\u{000B}' | '\u{000C}' | '\r' | ' ' | '\u{00A0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200A}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
    )
}

#[inline]
fn trim_search_whitespace(text: &str) -> &str {
    text.trim_matches(is_search_whitespace)
}

const MAX_PENDING_MARKS: usize = 64;
const MAX_PENDING_SIGMA_TAIL: usize = 64;
const MAX_ORIG_WS_RUN_BYTES: usize = 64;
const MAX_ORIG_SOFT_HYPHEN_RUN_BYTES: usize = 16;
const MAX_UNCOMMITTED_ORIG_BYTES: usize = 256;
const STREAM_BUFFER_FLUSH_BYTES: usize = 128 * 1024;

fn fold_grapheme(
    base: char,
    marks: &[PendingMark],
    case_sensitive: bool,
    match_diacritics: bool,
    scratch_cased: &mut String,
    scratch_trailing: &mut Vec<char>,
    out: &mut String,
) {
    out.clear();
    scratch_cased.clear();
    let push_cased = |ch: char, dst: &mut String| {
        if case_sensitive {
            dst.push(normalize_search_punctuation(ch));
        } else {
            for lc in ch.to_lowercase() {
                dst.push(normalize_search_punctuation(lc));
            }
        }
    };
    push_cased(base, scratch_cased);
    for m in marks {
        push_cased(m.ch, scratch_cased);
    }

    if !match_diacritics {
        for ch in scratch_cased.chars() {
            if !is_combining_mark(ch) {
                out.push(strip_latin_accent(ch));
            }
        }
        return;
    }

    nfc_normalize(scratch_cased, scratch_trailing, out);
}

fn fold_query_text(query: &str, case_sensitive: bool, match_diacritics: bool) -> String {
    let mut searcher =
        StreamingSearcher::new(String::new(), case_sensitive, false, match_diacritics, 0);
    for (idx, ch) in query.char_indices() {
        let end = idx + ch.len_utf8();
        searcher.push_char(ch, idx as u64, end as u64, 0, 0);
    }
    searcher.finish_folding();
    searcher.folded
}

#[derive(Debug, Clone, Copy)]
struct FoldedUnit {
    folded_start: u64,
    folded_end: u64,
    orig_start: u64,
    orig_end: u64,
    source_start: u64,
    source_end: u64,
    row_index: u64,
    line_index: u64,
}

#[derive(Debug, Clone, Copy)]
struct QueuedChar {
    ch: char,
    source_start: u64,
    source_end: u64,
    row_index: u64,
    line_index: u64,
}

#[derive(Debug, Clone, Copy)]
struct PendingMark {
    ch: char,
    orig_start: u64,
    orig_end: u64,
    source_start: u64,
    source_end: u64,
    row_index: u64,
    line_index: u64,
}

#[derive(Debug, Clone, Copy)]
struct PendingGrapheme {
    base: char,
    orig_start: u64,
    orig_end: u64,
    group_orig_end: u64,
    source_start: u64,
    source_end: u64,
    group_source_end: u64,
    marks_truncated: bool,
    row_index: u64,
    line_index: u64,
}

#[derive(Debug, Clone, Copy)]
struct PendingWhitespace {
    orig_start: u64,
    orig_end: u64,
    source_start: u64,
    source_end: u64,
    row_index: u64,
    line_index: u64,
    saw_line_break: bool,
}

#[derive(Debug, Clone, Copy)]
struct PendingHyphen {
    is_dash: bool,
    orig_start: u64,
    orig_end: u64,
    source_start: u64,
    source_end: u64,
    row_index: u64,
    line_index: u64,
    ws: Option<PendingWhitespace>,
}

struct StreamingSearcher {
    folded_query: String,
    case_sensitive: bool,
    whole_word: bool,
    match_diacritics: bool,
    max_matches: usize,
    query_first_word: usize,
    trailing_non_word: usize,
    has_word: bool,

    orig: String,
    orig_base: u64,
    trimmed_orig_before: bool,
    ws_orig_run_bytes: usize,
    soft_hyphen_orig_run_bytes: usize,
    uncommitted_orig_bytes: usize,

    folded: String,
    folded_base: u64,
    units: VecDeque<FoldedUnit>,
    search_cursor: u64,

    before_cased: bool,
    pending_sigma: Option<QueuedChar>,
    pending_sigma_tail: Vec<QueuedChar>,
    pending_grapheme: Option<PendingGrapheme>,
    pending_marks: Vec<PendingMark>,
    pending_hyphen: Option<PendingHyphen>,
    pending_ws: Option<PendingWhitespace>,
    last_folded_was_word: bool,
    scratch_fold: String,
    scratch_cased: String,
    scratch_trailing: Vec<char>,
    scratch_fast_bytes: Vec<u8>,

    matches: Vec<TextWindowSearchMatch>,
    truncated: bool,
}

impl StreamingSearcher {
    fn new(
        folded_query: String,
        case_sensitive: bool,
        whole_word: bool,
        match_diacritics: bool,
        max_matches: usize,
    ) -> Self {
        let query_first_word = folded_query
            .char_indices()
            .find(|(_, ch)| is_search_word_char(*ch))
            .map_or(folded_query.len(), |(idx, _)| idx);
        let query_end = folded_query
            .char_indices()
            .rfind(|(_, ch)| is_search_word_char(*ch))
            .map_or(query_first_word, |(idx, ch)| idx + ch.len_utf8());
        let has_word = query_first_word < query_end;
        let trailing_non_word = folded_query.len().saturating_sub(query_end);

        Self {
            folded_query,
            case_sensitive,
            whole_word,
            match_diacritics,
            max_matches,
            query_first_word,
            trailing_non_word,
            has_word,
            orig: String::new(),
            orig_base: 0,
            trimmed_orig_before: false,
            ws_orig_run_bytes: 0,
            soft_hyphen_orig_run_bytes: 0,
            uncommitted_orig_bytes: 0,
            folded: String::new(),
            folded_base: 0,
            units: VecDeque::new(),
            search_cursor: 0,
            before_cased: false,
            pending_sigma: None,
            pending_sigma_tail: Vec::new(),
            pending_grapheme: None,
            pending_marks: Vec::new(),
            pending_hyphen: None,
            pending_ws: None,
            last_folded_was_word: false,
            scratch_fold: String::new(),
            scratch_cased: String::new(),
            scratch_trailing: Vec::new(),
            scratch_fast_bytes: Vec::with_capacity(SEARCH_CHUNK_BYTES + 1024),
            matches: Vec::new(),
            truncated: false,
        }
    }

    fn push_char(
        &mut self,
        ch: char,
        source_start: u64,
        source_end: u64,
        row_index: u64,
        line_index: u64,
    ) {
        if self.case_sensitive {
            self.push_resolved_char(ch, ch, source_start, source_end, row_index, line_index);
            return;
        }

        let cased = is_cased(ch);
        let ignorable = !cased && is_case_ignorable(ch);

        if self.pending_sigma.is_some() {
            if ignorable && self.pending_sigma_tail.len() < MAX_PENDING_SIGMA_TAIL {
                self.pending_sigma_tail.push(QueuedChar {
                    ch,
                    source_start,
                    source_end,
                    row_index,
                    line_index,
                });
                return;
            }
            self.flush_pending_sigma(cased);
        }

        if ch == 'Σ' && self.before_cased {
            self.pending_sigma = Some(QueuedChar {
                ch,
                source_start,
                source_end,
                row_index,
                line_index,
            });
            return;
        }

        if cased {
            self.before_cased = true;
        } else if !ignorable {
            self.before_cased = false;
        }

        let resolved = if ch == 'Σ' { 'σ' } else { ch };
        self.push_resolved_char(
            ch,
            resolved,
            source_start,
            source_end,
            row_index,
            line_index,
        );
    }

    fn flush_pending_sigma(&mut self, after_cased: bool) {
        let Some(sigma) = self.pending_sigma.take() else {
            return;
        };
        let resolved = if after_cased { 'σ' } else { 'ς' };
        self.push_resolved_char(
            sigma.ch,
            resolved,
            sigma.source_start,
            sigma.source_end,
            sigma.row_index,
            sigma.line_index,
        );
        let tail = std::mem::take(&mut self.pending_sigma_tail);
        for item in &tail {
            self.push_resolved_char(
                item.ch,
                item.ch,
                item.source_start,
                item.source_end,
                item.row_index,
                item.line_index,
            );
        }
        self.pending_sigma_tail = tail;
        self.pending_sigma_tail.clear();
        // `Σ` is Cased and every buffered tail char is Case_Ignorable.
        self.before_cased = true;
    }

    #[allow(clippy::too_many_arguments)]
    fn push_resolved_char(
        &mut self,
        orig_ch: char,
        cased_ch: char,
        source_start: u64,
        source_end: u64,
        row_index: u64,
        line_index: u64,
    ) {
        let mark = is_combining_mark(cased_ch);
        let orig_start = self.orig_base + self.orig.len() as u64;

        let push_to_orig = if is_search_whitespace(orig_ch) {
            self.soft_hyphen_orig_run_bytes = 0;
            if self.ws_orig_run_bytes < MAX_ORIG_WS_RUN_BYTES
                && self.uncommitted_orig_bytes < MAX_UNCOMMITTED_ORIG_BYTES
            {
                self.ws_orig_run_bytes += orig_ch.len_utf8();
                true
            } else {
                false
            }
        } else if orig_ch == SOFT_HYPHEN {
            self.ws_orig_run_bytes = 0;
            if self.soft_hyphen_orig_run_bytes < MAX_ORIG_SOFT_HYPHEN_RUN_BYTES
                && self.uncommitted_orig_bytes < MAX_UNCOMMITTED_ORIG_BYTES
            {
                self.soft_hyphen_orig_run_bytes += orig_ch.len_utf8();
                true
            } else {
                false
            }
        } else if mark && self.pending_grapheme.is_some() {
            self.ws_orig_run_bytes = 0;
            self.soft_hyphen_orig_run_bytes = 0;
            self.pending_marks.len() < MAX_PENDING_MARKS
                && self.uncommitted_orig_bytes < MAX_UNCOMMITTED_ORIG_BYTES
        } else {
            self.ws_orig_run_bytes = 0;
            self.soft_hyphen_orig_run_bytes = 0;
            true
        };

        if push_to_orig {
            self.orig.push(orig_ch);
            self.uncommitted_orig_bytes += orig_ch.len_utf8();
        }
        let orig_end = self.orig_base + self.orig.len() as u64;

        if mark && let Some(ref mut g) = self.pending_grapheme {
            g.group_orig_end = orig_end;
            g.group_source_end = source_end;
            if self.pending_marks.len() < MAX_PENDING_MARKS {
                self.pending_marks.push(PendingMark {
                    ch: cased_ch,
                    orig_start,
                    orig_end,
                    source_start,
                    source_end,
                    row_index,
                    line_index,
                });
            } else {
                g.marks_truncated = true;
            }
            return;
        }

        if let Some(g) = self.pending_grapheme.take() {
            let marks = std::mem::take(&mut self.pending_marks);
            self.commit_grapheme(g, &marks);
            self.pending_marks = marks;
            self.pending_marks.clear();
        }
        self.pending_grapheme = Some(PendingGrapheme {
            base: cased_ch,
            orig_start,
            orig_end,
            group_orig_end: orig_end,
            source_start,
            source_end,
            group_source_end: source_end,
            marks_truncated: false,
            row_index,
            line_index,
        });
    }

    fn commit_grapheme(&mut self, g: PendingGrapheme, marks: &[PendingMark]) {
        if g.base == SOFT_HYPHEN && marks.is_empty() {
            self.flush_pending_controls();
            self.pending_hyphen = Some(PendingHyphen {
                is_dash: false,
                orig_start: g.orig_start,
                orig_end: g.orig_end,
                source_start: g.source_start,
                source_end: g.source_end,
                row_index: g.row_index,
                line_index: g.line_index,
                ws: None,
            });
            return;
        }

        if is_search_whitespace(g.base) && marks.is_empty() {
            let line_break = is_search_line_break(g.base);
            if let Some(ref mut hyph) = self.pending_hyphen {
                match hyph.ws {
                    Some(ref mut ws) => {
                        ws.orig_end = g.orig_end;
                        ws.source_end = g.source_end;
                        ws.saw_line_break |= line_break;
                    }
                    None => {
                        hyph.ws = Some(PendingWhitespace {
                            orig_start: g.orig_start,
                            orig_end: g.orig_end,
                            source_start: g.source_start,
                            source_end: g.source_end,
                            row_index: g.row_index,
                            line_index: g.line_index,
                            saw_line_break: line_break,
                        });
                    }
                }
                return;
            }
            match self.pending_ws {
                Some(ref mut ws) => {
                    ws.orig_end = g.orig_end;
                    ws.source_end = g.source_end;
                    ws.saw_line_break |= line_break;
                }
                None => {
                    self.pending_ws = Some(PendingWhitespace {
                        orig_start: g.orig_start,
                        orig_end: g.orig_end,
                        source_start: g.source_start,
                        source_end: g.source_end,
                        row_index: g.row_index,
                        line_index: g.line_index,
                        saw_line_break: line_break,
                    });
                }
            }
            return;
        }

        let mut folded_unit = String::new();
        std::mem::swap(&mut folded_unit, &mut self.scratch_fold);
        fold_grapheme(
            g.base,
            marks,
            self.case_sensitive,
            self.match_diacritics,
            &mut self.scratch_cased,
            &mut self.scratch_trailing,
            &mut folded_unit,
        );

        if folded_unit.is_empty() {
            std::mem::swap(&mut folded_unit, &mut self.scratch_fold);
            return;
        }

        if folded_unit == "-" {
            self.flush_pending_controls();
            self.pending_hyphen = Some(PendingHyphen {
                is_dash: true,
                orig_start: g.orig_start,
                orig_end: g.group_orig_end,
                source_start: g.source_start,
                source_end: g.group_source_end,
                row_index: g.row_index,
                line_index: g.line_index,
                ws: None,
            });
            std::mem::swap(&mut folded_unit, &mut self.scratch_fold);
            return;
        }

        let starts_with_word = folded_unit.chars().next().is_some_and(is_search_word_char);
        if let Some(hyph) = self.pending_hyphen.take() {
            let joins_word = hyph.ws.as_ref().is_some_and(|ws| {
                ws.saw_line_break && self.last_folded_was_word && starts_with_word
            });
            if !joins_word {
                if hyph.is_dash {
                    self.emit_folded_unit(
                        "-",
                        hyph.orig_start,
                        hyph.orig_end,
                        hyph.source_start,
                        hyph.source_end,
                        hyph.row_index,
                        hyph.line_index,
                    );
                }
                if let Some(ws) = hyph.ws {
                    self.emit_ws(ws);
                }
            }
        } else if let Some(ws) = self.pending_ws.take() {
            self.emit_ws(ws);
        }

        // Preserve 1:1 per-character offset mapping when a base + trailing marks
        // stayed uncomposed (e.g. `x\u0301` or `ב\u05B0` with Match Diacritics),
        // while mapping composed/stripped graphemes (`e\u0301` -> `é` or `e`) atomically.
        let linear_grapheme = !marks.is_empty()
            && !g.marks_truncated
            && folded_unit.chars().count() == 1 + marks.len()
            && folded_unit
                .chars()
                .zip(
                    std::iter::once(g.base.len_utf16())
                        .chain(marks.iter().map(|m| m.ch.len_utf16())),
                )
                .all(|(fc, orig_u16)| fc.len_utf16() == orig_u16);

        if linear_grapheme {
            let mut ch_buf = [0_u8; 4];
            let mut chars = folded_unit.chars();
            if let Some(base_fc) = chars.next() {
                let s = base_fc.encode_utf8(&mut ch_buf);
                self.emit_folded_unit(
                    s,
                    g.orig_start,
                    g.orig_end,
                    g.source_start,
                    g.source_end,
                    g.row_index,
                    g.line_index,
                );
            }
            for (mark_fc, mark) in chars.zip(marks.iter()) {
                let s = mark_fc.encode_utf8(&mut ch_buf);
                self.emit_folded_unit(
                    s,
                    mark.orig_start,
                    mark.orig_end,
                    mark.source_start,
                    mark.source_end,
                    mark.row_index,
                    mark.line_index,
                );
            }
        } else {
            self.emit_folded_unit(
                &folded_unit,
                g.orig_start,
                g.group_orig_end,
                g.source_start,
                g.group_source_end,
                g.row_index,
                g.line_index,
            );
        }
        self.last_folded_was_word = folded_unit.chars().last().is_some_and(is_search_word_char);
        std::mem::swap(&mut folded_unit, &mut self.scratch_fold);
    }

    fn flush_pending_controls(&mut self) {
        if let Some(hyph) = self.pending_hyphen.take() {
            if hyph.is_dash {
                self.emit_folded_unit(
                    "-",
                    hyph.orig_start,
                    hyph.orig_end,
                    hyph.source_start,
                    hyph.source_end,
                    hyph.row_index,
                    hyph.line_index,
                );
            }
            if let Some(ws) = hyph.ws {
                self.emit_ws(ws);
            }
        }
        if let Some(ws) = self.pending_ws.take() {
            self.emit_ws(ws);
        }
    }

    fn emit_ws(&mut self, ws: PendingWhitespace) {
        self.emit_folded_unit(
            " ",
            ws.orig_start,
            ws.orig_end,
            ws.source_start,
            ws.source_end,
            ws.row_index,
            ws.line_index,
        );
        self.last_folded_was_word = false;
    }

    #[allow(clippy::too_many_arguments)]
    fn emit_folded_unit(
        &mut self,
        text: &str,
        orig_start: u64,
        orig_end: u64,
        source_start: u64,
        source_end: u64,
        row_index: u64,
        line_index: u64,
    ) {
        self.uncommitted_orig_bytes = 0;
        let folded_start = self.folded_base + self.folded.len() as u64;
        self.folded.push_str(text);
        let folded_end = self.folded_base + self.folded.len() as u64;
        self.units.push_back(FoldedUnit {
            folded_start,
            folded_end,
            orig_start,
            orig_end,
            source_start,
            source_end,
            row_index,
            line_index,
        });
    }

    fn finish_folding(&mut self) {
        self.flush_pending_sigma(false);
        if let Some(g) = self.pending_grapheme.take() {
            let marks = std::mem::take(&mut self.pending_marks);
            self.commit_grapheme(g, &marks);
            self.pending_marks = marks;
            self.pending_marks.clear();
        }
        self.flush_pending_controls();
    }

    fn should_flush(&self) -> bool {
        self.folded.len() >= STREAM_BUFFER_FLUSH_BYTES
            || self.orig.len() >= STREAM_BUFFER_FLUSH_BYTES
    }

    fn flush_matches(&mut self, is_eof: bool) {
        if self.folded_query.is_empty() {
            return;
        }
        let qlen = self.folded_query.len() as u64;
        let mut search_local = utf8_char_floor(
            &self.folded,
            self.search_cursor.saturating_sub(self.folded_base) as usize,
        );

        while search_local <= self.folded.len() {
            let Some(rel) = self.folded[search_local..].find(&self.folded_query) else {
                // Keep at least `qlen - 1` tail bytes aligned backward to a UTF-8 char
                // boundary so cross-chunk matches remain valid and slicing never splits a code point.
                let tail_keep = (self.folded.len() as u64).min(qlen.saturating_sub(1));
                let desired_local = self.folded.len() - tail_keep as usize;
                let aligned_local = utf8_char_floor(&self.folded, desired_local);
                let next_cursor = self.folded_base + aligned_local as u64;
                self.search_cursor = self.search_cursor.max(next_cursor);
                break;
            };
            let found_local = search_local + rel;
            let end_local = found_local + self.folded_query.len();
            let found_global = self.folded_base + found_local as u64;
            let end_global = self.folded_base + end_local as u64;

            let (first_unit, last_unit) = match self.map_folded_range(found_global, end_global) {
                Some(pair) => pair,
                None => break,
            };

            if !is_eof {
                if end_local >= self.folded.len() {
                    break;
                }
                let orig_end_local = (last_unit.orig_end - self.orig_base) as usize;
                if self.orig[orig_end_local..]
                    .chars()
                    .take(SNIPPET_RADIUS_CHARS + 1)
                    .count()
                    <= SNIPPET_RADIUS_CHARS
                {
                    break;
                }
            }

            let whole_word_ok = !self.whole_word
                || !self.has_word
                || (!is_word_char_before(&self.folded, found_local + self.query_first_word)
                    && !is_word_char_at(&self.folded, end_local - self.trailing_non_word));

            if whole_word_ok {
                if self.matches.len() >= self.max_matches {
                    self.truncated = true;
                    return;
                }
                let orig_start_local = (first_unit.orig_start - self.orig_base) as usize;
                let orig_end_local = (last_unit.orig_end - self.orig_base) as usize;
                let (context_before, match_text, context_after) = build_folded_snippet(
                    &self.orig,
                    orig_start_local,
                    orig_end_local,
                    self.trimmed_orig_before,
                    !is_eof,
                );
                let line_number = first_unit.line_index + 1;
                let idx = self.matches.len();
                self.matches.push(TextWindowSearchMatch {
                    id: format!(
                        "txt-{}-{}-{idx}",
                        first_unit.source_start, last_unit.source_end
                    ),
                    anchor: AnchorLocation::Txt {
                        start_byte_offset: first_unit.source_start,
                        end_byte_offset: last_unit.source_end,
                        line_index: first_unit.line_index,
                    },
                    row_index: first_unit.row_index,
                    line_number,
                    location_label: format!("Line {line_number}"),
                    context_before,
                    match_text,
                    context_after,
                });
            }

            self.search_cursor = end_global;
            search_local = end_local;
        }

        if !is_eof {
            self.drain_consumed();
        }
    }

    fn finish(&mut self) {
        self.finish_folding();
        self.flush_matches(true);
    }

    fn map_folded_range(&self, found: u64, end: u64) -> Option<(FoldedUnit, FoldedUnit)> {
        let first_idx = self.units.partition_point(|u| u.folded_end <= found);
        let last_idx = self
            .units
            .partition_point(|u| u.folded_start < end)
            .checked_sub(1)?;
        let first = *self.units.get(first_idx)?;
        let last = *self.units.get(last_idx)?;
        Some((first, last))
    }

    fn drain_consumed(&mut self) {
        let keep_folded_global = self.search_cursor.saturating_sub(4);
        let keep_folded_local = utf8_char_floor(
            &self.folded,
            keep_folded_global.saturating_sub(self.folded_base) as usize,
        );
        if keep_folded_local == 0 {
            if self.units.is_empty() && self.orig.len() >= STREAM_BUFFER_FLUSH_BYTES {
                self.trim_orig_when_units_empty();
            }
            return;
        }
        let aligned_folded_global = self.folded_base + keep_folded_local as u64;
        let first_kept_idx = self
            .units
            .partition_point(|u| u.folded_end <= aligned_folded_global);
        let Some(first_kept_unit) = self.units.get(first_kept_idx).copied() else {
            return;
        };

        let unit_orig_local = (first_kept_unit.orig_start - self.orig_base) as usize;
        let mut snippet_keep_local = unit_orig_local;
        for (count, (idx, _)) in self.orig[..unit_orig_local]
            .char_indices()
            .rev()
            .enumerate()
        {
            snippet_keep_local = idx;
            if count + 1 >= SNIPPET_RADIUS_CHARS {
                break;
            }
        }

        self.folded.drain(..keep_folded_local);
        self.folded_base = aligned_folded_global;

        if snippet_keep_local > 0 {
            self.orig.drain(..snippet_keep_local);
            self.orig_base += snippet_keep_local as u64;
            self.trimmed_orig_before = true;
        }

        while let Some(front) = self.units.front() {
            if front.folded_end <= self.folded_base && front.orig_end <= self.orig_base {
                self.units.pop_front();
            } else {
                break;
            }
        }
    }

    fn trim_orig_when_units_empty(&mut self) {
        let mut keep_start = self.orig.len();
        let mut kept_units = 0_usize;
        for (idx, ch) in self.orig.char_indices().rev() {
            keep_start = idx;
            kept_units += ch.len_utf16();
            if kept_units >= SNIPPET_RADIUS_CHARS {
                break;
            }
        }
        if keep_start == 0 {
            return;
        }
        self.orig.drain(..keep_start);
        self.orig_base += keep_start as u64;
        self.trimmed_orig_before = true;
        if let Some(ref mut g) = self.pending_grapheme {
            g.orig_start = g.orig_start.max(self.orig_base);
            g.orig_end = g.orig_end.max(self.orig_base);
            g.group_orig_end = g.group_orig_end.max(self.orig_base);
        }
        for mark in &mut self.pending_marks {
            mark.orig_start = mark.orig_start.max(self.orig_base);
            mark.orig_end = mark.orig_end.max(self.orig_base);
        }
        if let Some(ref mut h) = self.pending_hyphen {
            h.orig_start = h.orig_start.max(self.orig_base);
            h.orig_end = h.orig_end.max(self.orig_base);
            if let Some(ref mut ws) = h.ws {
                ws.orig_start = ws.orig_start.max(self.orig_base);
                ws.orig_end = ws.orig_end.max(self.orig_base);
            }
        }
        if let Some(ref mut ws) = self.pending_ws {
            ws.orig_start = ws.orig_start.max(self.orig_base);
            ws.orig_end = ws.orig_end.max(self.orig_base);
        }
    }

    fn try_fast_skip_ascii_chunk(
        &mut self,
        chunk: &TextChunk,
        row_index: &mut u64,
        line_index: &mut u64,
        row_units: &mut usize,
    ) -> bool {
        if !chunk.text.is_ascii()
            || chunk.text.len() < 256
            || self.folded_query.is_empty()
            || self.pending_sigma.is_some()
            || !self.pending_marks.is_empty()
            || self
                .pending_grapheme
                .as_ref()
                .is_some_and(|g| !g.base.is_ascii())
        {
            return false;
        }

        let bytes = chunk.text.as_bytes();
        let scan_bytes = if chunk.is_last {
            bytes
        } else {
            &bytes[..bytes.len() - 1]
        };

        let search_local = utf8_char_floor(
            &self.folded,
            self.search_cursor.saturating_sub(self.folded_base) as usize,
        );
        let tail_slice = &self.folded[search_local..];

        // If `folded_query` contains a non-whitespace, non-hyphen ASCII byte that
        // is completely absent from the pending tail and this chunk, skip folding.
        let mut probe_hit = true;
        if let Some(probe) = ascii_fast_probe_byte(&self.folded_query) {
            let tail_has = tail_slice.as_bytes().contains(&probe);
            let pending_has = self.pending_grapheme.is_some_and(|g| {
                let gb = g.base as u8;
                if self.case_sensitive {
                    gb == probe
                } else {
                    gb.to_ascii_lowercase() == probe
                }
            });
            if !tail_has && !pending_has {
                let chunk_has = if self.case_sensitive || !probe.is_ascii_lowercase() {
                    scan_bytes.contains(&probe)
                } else {
                    scan_bytes.iter().any(|&b| (b | 0x20) == probe)
                };
                if !chunk_has {
                    probe_hit = false;
                }
            }
        }

        if probe_hit {
            let max_out = tail_slice.len() + scan_bytes.len() + 6;
            if self.scratch_fast_bytes.len() < max_out {
                self.scratch_fast_bytes.resize(max_out, 0);
            }
            let out = &mut self.scratch_fast_bytes[..max_out];
            out[..tail_slice.len()].copy_from_slice(tail_slice.as_bytes());
            let mut w = tail_slice.len();

            let mut hyph = self.pending_hyphen.as_ref().map(|h| {
                (
                    h.is_dash,
                    h.ws.is_some(),
                    h.ws.as_ref().is_some_and(|ws| ws.saw_line_break),
                )
            });
            let mut ws_pending = self.pending_ws.is_some();
            let mut last_word = self.last_folded_was_word;
            let case_sensitive = self.case_sensitive;

            if let Some(g) = self.pending_grapheme {
                w = fast_step_ascii_byte_slice(
                    g.base as u8,
                    case_sensitive,
                    &mut hyph,
                    &mut ws_pending,
                    &mut last_word,
                    out,
                    w,
                );
            }

            w = if case_sensitive {
                fast_fold_ascii::<true>(
                    scan_bytes,
                    out,
                    w,
                    &mut hyph,
                    &mut ws_pending,
                    &mut last_word,
                )
            } else {
                fast_fold_ascii::<false>(
                    scan_bytes,
                    out,
                    w,
                    &mut hyph,
                    &mut ws_pending,
                    &mut last_word,
                )
            };

            if chunk.is_last
                && let Some((is_dash, has_ws, _)) = hyph.take()
            {
                if is_dash {
                    out[w] = b'-';
                    w += 1;
                }
                if has_ws {
                    out[w] = b' ';
                    w += 1;
                }
            }

            let Ok(hay) = std::str::from_utf8(&out[..w]) else {
                return false;
            };
            if !self.whole_word || !self.has_word {
                if hay.contains(&self.folded_query) {
                    return false;
                }
            } else {
                let qlen = self.folded_query.len();
                let query_first_word = self.query_first_word;
                let trailing_non_word = self.trailing_non_word;
                for (found, _) in hay.match_indices(&self.folded_query) {
                    let left_is_word = if found + query_first_word > 0 {
                        is_word_char_before_fast(hay, found + query_first_word)
                    } else if search_local > 0 {
                        is_word_char_before_fast(&self.folded, search_local)
                    } else {
                        false
                    };
                    if left_is_word {
                        continue;
                    }
                    let word_end = found + qlen - trailing_non_word;
                    if word_end < hay.len() {
                        if !is_word_char_at_fast(hay, word_end) {
                            return false;
                        }
                    } else if chunk.is_last || hyph.is_some() || found < tail_slice.len() {
                        return false;
                    }
                    // `word_end == hay.len()` on a non-last chunk with no trailing
                    // delimiter yet: keep the tail via `bytes[cut - 1..]` so the next
                    // chunk supplies right-side word-boundary context before deciding.
                }
            }
        }

        if chunk.is_last {
            advance_ascii_lines_and_rows(bytes, row_index, line_index, row_units);
            self.folded_base += (self.folded.len() as u64).max(bytes.len() as u64);
            self.search_cursor = self.folded_base;
            self.folded.clear();
            self.orig.clear();
            self.units.clear();
            self.pending_grapheme = None;
            self.pending_marks.clear();
            self.pending_hyphen = None;
            self.pending_ws = None;
            self.trimmed_orig_before = true;
            self.ws_orig_run_bytes = 0;
            self.soft_hyphen_orig_run_bytes = 0;
            self.uncommitted_orig_bytes = 0;
            return true;
        }

        let need = self.folded_query.len() + SNIPPET_RADIUS_CHARS + 16;
        let mut plain = 0_usize;
        let mut cut_byte = None;
        for pos in (1..bytes.len() - 1).rev() {
            let b = bytes[pos];
            if b > b' ' && b != b'-' && b != 0x7F {
                plain += 1;
                if plain >= need {
                    let prev = bytes[pos - 1];
                    if prev > b' ' && prev != b'-' && prev != 0x7F {
                        cut_byte = Some(pos);
                        break;
                    }
                }
            }
        }
        let Some(cut) = cut_byte else {
            return false;
        };

        // Start feeding one plain byte earlier (`cut - 1`) with `search_cursor`
        // placed at `folded_base + 1`, so `self.folded[0]` preserves the exact
        // left-neighbor character for whole-word boundary checks at `cut`.
        let feed_start = cut - 1;
        advance_ascii_lines_and_rows(&bytes[..feed_start], row_index, line_index, row_units);
        self.folded_base += self.folded.len() as u64 + feed_start as u64;
        self.search_cursor = self.folded_base + 1;
        self.folded.clear();
        self.orig.clear();
        self.units.clear();
        self.pending_grapheme = None;
        self.pending_marks.clear();
        self.pending_hyphen = None;
        self.pending_ws = None;
        self.last_folded_was_word = feed_start > 0 && bytes[feed_start - 1].is_ascii_alphanumeric();
        let mut before_cased = false;
        let mut k = feed_start;
        while k > 0 {
            k -= 1;
            let ch = bytes[k] as char;
            if is_cased(ch) {
                before_cased = true;
                break;
            }
            if !is_case_ignorable(ch) {
                break;
            }
        }
        self.before_cased = before_cased;
        self.trimmed_orig_before = true;
        self.ws_orig_run_bytes = 0;
        self.soft_hyphen_orig_run_bytes = 0;
        self.uncommitted_orig_bytes = 0;

        let mut cursor = SpanCursor::new(chunk);
        cursor.advance_to(feed_start);
        for (rel, &b) in bytes[feed_start..].iter().enumerate() {
            let utf8_off = feed_start + rel;
            let ch = b as char;
            let ch_start = cursor.source_offset_before(utf8_off);
            let ch_end = cursor.source_offset_after(utf8_off, 1);
            if b == b'\n' {
                self.push_char('\n', ch_start, ch_end, *row_index, *line_index);
                *row_index += 1;
                *line_index += 1;
                *row_units = 0;
            } else {
                if *row_units + 1 > MAX_ROW_UNITS {
                    *row_index += 1;
                    *row_units = 0;
                }
                self.push_char(ch, ch_start, ch_end, *row_index, *line_index);
                *row_units += 1;
            }
        }
        self.flush_matches(false);
        true
    }
}

#[inline]
fn ascii_fast_probe_byte(folded_query: &str) -> Option<u8> {
    let mut best: Option<(u8, u8)> = None;
    for &b in folded_query.as_bytes() {
        if b <= b' ' || b == b'-' || b >= 0x7F {
            continue;
        }
        // Score rarity lightly so common vowels aren't chosen ahead of rare letters/symbols.
        let score = match b {
            b'z' | b'q' | b'x' | b'j' | b'k' | b'v' => 3,
            b'0'..=b'9' => 2,
            b'a' | b'e' | b'i' | b'o' | b'u' | b's' | b't' | b'r' | b'n' | b'l' => 0,
            _ => 1,
        };
        if best.is_none_or(|(_, s)| score > s) {
            best = Some((b, score));
            if score == 3 {
                break;
            }
        }
    }
    best.map(|(b, _)| b)
}

#[inline]
fn is_ascii_ws_byte(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\n' | 0x0B | 0x0C | b'\r')
}

#[inline]
fn fast_step_ascii_byte_slice(
    b: u8,
    case_sensitive: bool,
    hyph: &mut Option<(bool, bool, bool)>,
    ws_pending: &mut bool,
    last_word: &mut bool,
    out: &mut [u8],
    mut w: usize,
) -> usize {
    if is_ascii_ws_byte(b) {
        let lb = b == b'\n' || b == b'\r';
        if let Some((_, has_ws, saw_lb)) = hyph {
            *has_ws = true;
            *saw_lb |= lb;
        } else {
            *ws_pending = true;
        }
        return w;
    }

    if b == b'-' {
        if let Some((is_dash, has_ws, _)) = hyph.take() {
            if is_dash {
                out[w] = b'-';
                w += 1;
            }
            if has_ws {
                out[w] = b' ';
                w += 1;
            }
            *last_word = false;
        } else if *ws_pending {
            *ws_pending = false;
            out[w] = b' ';
            w += 1;
            *last_word = false;
        }
        *hyph = Some((true, false, false));
        return w;
    }

    let fb = if !case_sensitive && b.is_ascii_uppercase() {
        b + 32
    } else {
        b
    };
    let is_word = fb.is_ascii_alphanumeric();
    if let Some((is_dash, has_ws, saw_lb)) = hyph.take() {
        let joins_word = has_ws && saw_lb && *last_word && is_word;
        if !joins_word {
            if is_dash {
                out[w] = b'-';
                w += 1;
            }
            if has_ws {
                out[w] = b' ';
                w += 1;
            }
        }
    } else if *ws_pending {
        *ws_pending = false;
        out[w] = b' ';
        w += 1;
    }
    out[w] = fb;
    w += 1;
    *last_word = is_word;
    w
}

#[inline]
fn fast_fold_ascii<const CASE_SENSITIVE: bool>(
    scan_bytes: &[u8],
    out: &mut [u8],
    mut w: usize,
    hyph: &mut Option<(bool, bool, bool)>,
    ws_pending: &mut bool,
    last_word: &mut bool,
) -> usize {
    let initial_w = w;
    if *ws_pending && hyph.is_none() {
        out[w] = b' ';
        w += 1;
    }
    for &b in scan_bytes {
        if hyph.is_none() {
            if b > b' ' {
                if b != b'-' {
                    *ws_pending = false;
                    out[w] = if !CASE_SENSITIVE && b.is_ascii_uppercase() {
                        b + 32
                    } else {
                        b
                    };
                    w += 1;
                } else {
                    *last_word = if *ws_pending {
                        false
                    } else if w > initial_w {
                        out[w - 1].is_ascii_alphanumeric()
                    } else {
                        *last_word
                    };
                    *ws_pending = false;
                    *hyph = Some((true, false, false));
                }
            } else if is_ascii_ws_byte(b) {
                if !*ws_pending {
                    out[w] = b' ';
                    w += 1;
                    *ws_pending = true;
                }
            } else {
                *ws_pending = false;
                out[w] = b;
                w += 1;
            }
            continue;
        }

        if is_ascii_ws_byte(b) {
            let lb = b == b'\n' || b == b'\r';
            if let Some((_, has_ws, saw_lb)) = hyph {
                *has_ws = true;
                *saw_lb |= lb;
            }
        } else if b == b'-' {
            if let Some((is_dash, has_ws, _)) = hyph.take() {
                if is_dash {
                    out[w] = b'-';
                    w += 1;
                }
                if has_ws {
                    out[w] = b' ';
                    w += 1;
                }
            }
            *last_word = false;
            *hyph = Some((true, false, false));
        } else {
            let fb = if !CASE_SENSITIVE && b.is_ascii_uppercase() {
                b + 32
            } else {
                b
            };
            let is_word = fb.is_ascii_alphanumeric();
            if let Some((is_dash, has_ws, saw_lb)) = hyph.take() {
                let joins_word = has_ws && saw_lb && *last_word && is_word;
                if !joins_word {
                    if is_dash {
                        out[w] = b'-';
                        w += 1;
                    }
                    if has_ws {
                        out[w] = b' ';
                        w += 1;
                    }
                }
            }
            out[w] = fb;
            w += 1;
            *last_word = is_word;
        }
    }
    w
}

fn advance_ascii_lines_and_rows(
    bytes: &[u8],
    row_index: &mut u64,
    line_index: &mut u64,
    row_units: &mut usize,
) {
    let mut pos = 0_usize;
    while pos < bytes.len() {
        if let Some(rel) = bytes[pos..].iter().position(|&b| b == b'\n') {
            let seg_len = rel;
            if *row_units + seg_len <= MAX_ROW_UNITS {
                *row_index += 1;
            } else {
                let rem = seg_len - (MAX_ROW_UNITS - *row_units);
                let wraps = 1 + (rem - 1) / MAX_ROW_UNITS;
                *row_index += wraps as u64 + 1;
            }
            *line_index += 1;
            *row_units = 0;
            pos += rel + 1;
        } else {
            let seg_len = bytes.len() - pos;
            if *row_units + seg_len <= MAX_ROW_UNITS {
                *row_units += seg_len;
            } else {
                let rem = seg_len - (MAX_ROW_UNITS - *row_units);
                let wraps = 1 + (rem - 1) / MAX_ROW_UNITS;
                *row_index += wraps as u64;
                let last_fill = rem % MAX_ROW_UNITS;
                *row_units = if last_fill == 0 {
                    MAX_ROW_UNITS
                } else {
                    last_fill
                };
            }
            break;
        }
    }
}

fn utf8_char_floor(text: &str, byte_index: usize) -> usize {
    let mut idx = byte_index.min(text.len());
    while idx > 0 && !text.is_char_boundary(idx) {
        idx -= 1;
    }
    idx
}

#[inline]
fn is_word_char_before_fast(text: &str, idx: usize) -> bool {
    let bytes = text.as_bytes();
    if idx == 0 {
        return false;
    }
    let prev = bytes[idx - 1];
    if prev < 0x80 {
        prev.is_ascii_alphanumeric()
    } else {
        is_word_char_before(text, idx)
    }
}

#[inline]
fn is_word_char_at_fast(text: &str, idx: usize) -> bool {
    let bytes = text.as_bytes();
    if idx >= bytes.len() {
        return false;
    }
    let cur = bytes[idx];
    if cur < 0x80 {
        cur.is_ascii_alphanumeric()
    } else {
        is_word_char_at(text, idx)
    }
}

fn is_word_char_before(text: &str, idx: usize) -> bool {
    let safe_idx = utf8_char_floor(text, idx);
    text[..safe_idx]
        .chars()
        .next_back()
        .is_some_and(is_search_word_char)
}

fn is_word_char_at(text: &str, idx: usize) -> bool {
    let safe_idx = utf8_char_floor(text, idx);
    text[safe_idx..]
        .chars()
        .next()
        .is_some_and(is_search_word_char)
}

fn collapse_snippet_whitespace(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_ws = false;
    for ch in text.chars() {
        if is_search_whitespace(ch) {
            if !in_ws {
                out.push(' ');
                in_ws = true;
            }
        } else {
            out.push(ch);
            in_ws = false;
        }
    }
    out
}

fn build_folded_snippet(
    orig: &str,
    start: usize,
    end: usize,
    has_trimmed_before: bool,
    has_more_after: bool,
) -> (String, String, String) {
    let mut before_start = start;
    let mut before_count = 0_usize;
    for (idx, ch) in orig[..start].char_indices().rev() {
        before_start = idx;
        before_count += ch.len_utf16();
        if before_count >= SNIPPET_RADIUS_CHARS {
            break;
        }
    }
    let has_earlier = has_trimmed_before || before_start > 0;

    let mut after_end = end;
    let mut after_count = 0_usize;
    for (rel, ch) in orig[end..].char_indices() {
        after_end = end + rel + ch.len_utf8();
        after_count += ch.len_utf16();
        if after_count >= SNIPPET_RADIUS_CHARS {
            break;
        }
    }
    let has_later = has_more_after || after_end < orig.len();

    let raw_before = collapse_snippet_whitespace(&orig[before_start..start]);
    let trimmed_before = raw_before.trim_start_matches(is_search_whitespace);
    let match_text = collapse_snippet_whitespace(&orig[start..end]);
    let raw_after = collapse_snippet_whitespace(&orig[end..after_end]);
    let trimmed_after = raw_after.trim_end_matches(is_search_whitespace);

    (
        format!("{}{}", if has_earlier { "…" } else { "" }, trimmed_before),
        match_text,
        format!("{}{}", trimmed_after, if has_later { "…" } else { "" }),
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

struct TocOverflowContext<'a> {
    path: &'a Path,
    encoding: Option<&'a str>,
    decoders: &'a DecoderRegistry,
    cancelled: &'a AtomicBool,
}

/// Lightweight heading scanner for large indexed TXT files.
///
/// Mirrors `apps/desktop/src/features/reader/txt/headings.ts`: consecutive headings
/// are buffered until prose settles them, stacked levels (`Part One` -> `Chapter 1`,
/// `第一章` -> `第一节`) stay joined, and repeated-rank front-matter TOC blocks are
/// suppressed.
///
/// Internally headings have four structural ranks (`0` = named front/back-matter like
/// `序章`/`Prologue`, `1` = part/volume, `2` = numbered chapter, `3` = section `节`/`節`),
/// so `pending_tail` holds at most 4 entries regardless of TOC length. Evicted TOC entries
/// are tracked in `listed_ranks` and a bounded `listed_keys` set so long TOC blocks never
/// hit `MAX_HEADINGS` before filtering or grow memory without bound. If `listed_keys`
/// saturates, the byte range of unrecorded evicted TOC entries is remembered and
/// streamed once on settlement for at most the tail candidates, keeping deduplication
/// exact in bounded memory.
#[derive(Debug)]
struct HeadingScanner {
    headings: Vec<HeadingCandidate>,
    pending_tail: Vec<HeadingCandidate>,
    has_toc_prefix: bool,
    run_count: usize,
    rank_counts: [usize; 4],
    run_has_ambiguous: bool,
    run_has_prose_like: bool,
    run_has_toc_header: bool,
    saw_toc_header: bool,
    current_chapter_key: Option<String>,
    first_evicted_prefix: Vec<HeadingCandidate>,
    single_chapter_extra_sections: Vec<HeadingCandidate>,
    listed_ranks: u8,
    listed_keys: std::collections::HashSet<String>,
    toc_keys_saturated: bool,
    toc_overflow_start_byte: Option<u64>,
    toc_overflow_end_byte: u64,
    toc_overflow_initial_chapter_key: Option<String>,
    previous_blank: bool,
    pending_caps: Option<HeadingCandidate>,
}

impl Default for HeadingScanner {
    fn default() -> Self {
        Self {
            headings: Vec::new(),
            pending_tail: Vec::new(),
            has_toc_prefix: false,
            run_count: 0,
            rank_counts: [0, 0, 0, 0],
            run_has_ambiguous: false,
            run_has_prose_like: false,
            run_has_toc_header: false,
            saw_toc_header: false,
            current_chapter_key: None,
            first_evicted_prefix: Vec::new(),
            single_chapter_extra_sections: Vec::new(),
            listed_ranks: 0,
            listed_keys: std::collections::HashSet::new(),
            toc_keys_saturated: false,
            toc_overflow_start_byte: None,
            toc_overflow_end_byte: 0,
            toc_overflow_initial_chapter_key: None,
            // Start of file counts as a blank line for all-caps headings, matching `headings.ts`.
            previous_blank: true,
            pending_caps: None,
        }
    }
}

#[derive(Debug, Clone)]
struct HeadingCandidate {
    row: u64,
    start_byte: u64,
    label: String,
    key: String,
    /// Display level emitted to the frontend (`0` = part/volume, `1` = chapter/section).
    level: u8,
    /// Structural rank used for TOC repetition detection:
    /// `0` = named (`序章`/`Prologue`), `1` = part/volume, `2` = numbered chapter, `3` = section (`节`/`節`).
    rank: u8,
    enclosing_chapter_key: Option<String>,
    numbered: bool,
    titled: bool,
    has_inline_title: bool,
    ambiguous_chinese: bool,
    prose_like_chinese: bool,
    joined: bool,
}

#[derive(Debug)]
struct MatchedHeading {
    level: u8,
    rank: u8,
    label: String,
    key: String,
    has_inline_title: bool,
    ambiguous_chinese: bool,
    prose_like_chinese: bool,
}

impl HeadingScanner {
    #[cfg(test)]
    fn push(&mut self, row: u64, start_byte: u64, text: &str) {
        let _ = self.push_with_context(row, start_byte, text, None);
    }

    fn push_with_context(
        &mut self,
        row: u64,
        start_byte: u64,
        text: &str,
        overflow_ctx: Option<&TocOverflowContext<'_>>,
    ) -> CoreResult<()> {
        let trimmed = text.trim();
        let blank = trimmed.is_empty();

        if let Some(caps) = self.pending_caps.take() {
            if blank {
                self.push_candidate(caps);
            } else {
                self.flush_run_with_context(overflow_ctx, false)?;
            }
        }

        if blank {
            self.previous_blank = true;
            return Ok(());
        }

        let was_blank = self.previous_blank;
        self.previous_blank = false;

        if trimmed.chars().count() > MAX_HEADING_CHARS {
            self.flush_run_with_context(overflow_ctx, was_blank)?;
            self.saw_toc_header = false;
            return Ok(());
        }

        // Recognize explicit TOC headers (`CONTENTS`, `Contents`, `目录`, `TABLE OF CONTENTS`)
        // before the all-caps heading branch so uppercase `CONTENTS` is never promoted to a chapter.
        if is_toc_header_line(trimmed) {
            self.flush_run_with_context(overflow_ctx, was_blank)?;
            self.saw_toc_header = true;
            return Ok(());
        }

        if let Some(matched) = match_heading_line(trimmed) {
            self.push_candidate(HeadingCandidate {
                row,
                start_byte,
                label: matched.label,
                key: matched.key,
                level: matched.level,
                rank: matched.rank,
                enclosing_chapter_key: None,
                numbered: true,
                titled: false,
                has_inline_title: matched.has_inline_title,
                ambiguous_chinese: matched.ambiguous_chinese,
                prose_like_chinese: matched.prose_like_chinese,
                joined: false,
            });
            return Ok(());
        }

        // Absorb an all-caps subtitle directly under a numbered heading (`CHAPTER I\nTHE STORM`)
        // without relaxing the blank-line requirement for standalone all-caps headings.
        if !was_blank
            && let Some(last) = self.pending_tail.last_mut()
            && last.numbered
            && !last.titled
            && is_all_caps_title(trimmed)
        {
            let tidy = collapse_spaces(trimmed);
            last.titled = true;
            if !last.has_inline_title {
                last.label = format!("{}: {}", last.label, tidy);
                last.has_inline_title = true;
            }
            return Ok(());
        }

        if was_blank && is_all_caps_title(trimmed) {
            let label = collapse_spaces(trimmed);
            let key = heading_key(&label);
            self.pending_caps = Some(HeadingCandidate {
                row,
                start_byte,
                label,
                key,
                level: 1,
                rank: 2,
                enclosing_chapter_key: None,
                numbered: false,
                titled: false,
                has_inline_title: false,
                ambiguous_chinese: false,
                prose_like_chinese: false,
                joined: false,
            });
            return Ok(());
        }

        self.flush_run_with_context(overflow_ctx, was_blank)?;
        self.saw_toc_header = false;
        Ok(())
    }

    #[cfg(test)]
    fn push_prose(&mut self) {
        let _ = self.push_prose_with_context(None);
    }

    fn push_prose_with_context(
        &mut self,
        overflow_ctx: Option<&TocOverflowContext<'_>>,
    ) -> CoreResult<()> {
        let was_blank = self.previous_blank;
        self.pending_caps = None;
        self.previous_blank = false;
        self.flush_run_with_context(overflow_ctx, was_blank)?;
        self.saw_toc_header = false;
        Ok(())
    }

    fn push_candidate(&mut self, mut candidate: HeadingCandidate) {
        if self.headings.len() >= MAX_HEADINGS {
            return;
        }
        if let Some(last) = self.pending_tail.last_mut()
            && !candidate.numbered
            && last.numbered
            && !last.titled
        {
            // `CHAPTER I` then `THE STORM`: one heading, titled.
            last.titled = true;
            if !last.has_inline_title {
                last.label = format!("{}: {}", last.label, candidate.label);
                last.has_inline_title = true;
            }
            return;
        }
        if self.run_count == 0 {
            self.run_has_toc_header = self.saw_toc_header;
            self.saw_toc_header = false;
        }
        // Scope section keys (`rank == 3`, e.g. `第一节`) under their enclosing chapter so
        // `第一章 / 第一节` and `第二章 / 第一节` in a TOC stay distinct while still matching
        // when the body restarts at `第一章 / 第一节`.
        candidate.enclosing_chapter_key = self.current_chapter_key.clone();
        match candidate.rank {
            1 => self.current_chapter_key = None,
            0 | 2 => self.current_chapter_key = Some(candidate.key.clone()),
            3 => {
                if let Some(chapter_key) = &self.current_chapter_key {
                    candidate.key = format!("{chapter_key} / {}", candidate.key);
                }
            }
            _ => {}
        }

        self.run_count += 1;
        let rank_idx = usize::from(candidate.rank.min(3));
        self.rank_counts[rank_idx] += 1;
        if self.rank_counts[0] > 1 || self.rank_counts[1] > 1 || self.rank_counts[2] > 1 {
            self.single_chapter_extra_sections.clear();
        }
        self.run_has_ambiguous |= candidate.ambiguous_chinese;
        self.run_has_prose_like |= candidate.prose_like_chinese;

        // Only treat a run as a candidate TOC when a rank actually repeats (or we are
        // already inside a repeated-rank TOC run and return to a coarser/equal rank).
        // Distinct opening ranks like `序章` (0) -> `第一卷` (1) -> `第一章` (2) -> `第一节` (3)
        // stay intact without triggering TOC eviction.
        let same_rank_in_tail = self
            .pending_tail
            .iter()
            .any(|item| item.rank == candidate.rank);
        let evict_end = if same_rank_in_tail || self.has_toc_prefix {
            self.pending_tail
                .iter()
                .rposition(|item| item.rank >= candidate.rank)
        } else {
            None
        };
        if let Some(evict_end) = evict_end {
            let was_toc = self.has_toc_prefix;
            self.has_toc_prefix = true;
            for evicted in self.pending_tail.drain(..=evict_end) {
                if !was_toc {
                    self.first_evicted_prefix.push(evicted.clone());
                } else if self.rank_counts[0] <= 1
                    && self.rank_counts[1] <= 1
                    && self.rank_counts[2] == 1
                    && evicted.rank == 3
                    && self.headings.len()
                        + self.first_evicted_prefix.len()
                        + self.single_chapter_extra_sections.len()
                        < MAX_HEADINGS
                {
                    self.single_chapter_extra_sections.push(evicted.clone());
                }
                self.listed_ranks |= 1_u8 << evicted.rank;
                if self.listed_keys.contains(evicted.key.as_str()) {
                    continue;
                }
                if self.listed_keys.len() < MAX_TOC_KEYS {
                    self.listed_keys.insert(evicted.key);
                } else {
                    self.toc_keys_saturated = true;
                    if self.toc_overflow_start_byte.is_none() {
                        self.toc_overflow_start_byte = Some(evicted.start_byte);
                        self.toc_overflow_initial_chapter_key = evicted.enclosing_chapter_key;
                    }
                    self.toc_overflow_end_byte = evicted.start_byte;
                }
            }
        }
        self.pending_tail.push(candidate);
    }

    /// Prose settles the buffered heading run, matching `headings.ts`'s `prose()`.
    ///
    /// A run with no repeated structural rank (`Part One` -> `Chapter 1`, `序章` -> `第一卷` ->
    /// `第一章` -> `第一节`) stays whole with subsequent entries marked `joined: true`.
    /// A run that repeats a rank is a table of contents; at most its tail heading the
    /// text that follows survives. Runs containing separator-less Chinese candidates
    /// or only repeated sections under a single chapter require independent TOC evidence
    /// before dropping the opening chapter entry.
    fn flush_run_with_context(
        &mut self,
        overflow_ctx: Option<&TocOverflowContext<'_>>,
        ended_by_blank_or_eof: bool,
    ) -> CoreResult<()> {
        if self.pending_tail.is_empty() {
            self.has_toc_prefix = false;
            self.run_count = 0;
            self.rank_counts = [0, 0, 0, 0];
            self.run_has_ambiguous = false;
            self.run_has_prose_like = false;
            self.run_has_toc_header = false;
            self.current_chapter_key = None;
            self.first_evicted_prefix.clear();
            self.single_chapter_extra_sections.clear();
            self.listed_ranks = 0;
            self.listed_keys.clear();
            self.toc_keys_saturated = false;
            self.toc_overflow_start_byte = None;
            self.toc_overflow_end_byte = 0;
            self.toc_overflow_initial_chapter_key = None;
            return Ok(());
        }
        let tail = std::mem::take(&mut self.pending_tail);
        let has_toc = std::mem::replace(&mut self.has_toc_prefix, false);
        let run_count = std::mem::take(&mut self.run_count);
        let rank_counts = std::mem::take(&mut self.rank_counts);
        let run_has_ambiguous = std::mem::replace(&mut self.run_has_ambiguous, false);
        let run_has_prose_like = std::mem::replace(&mut self.run_has_prose_like, false);
        let run_has_toc_header = std::mem::replace(&mut self.run_has_toc_header, false);
        self.current_chapter_key = None;
        let first_evicted_prefix = std::mem::take(&mut self.first_evicted_prefix);
        let single_chapter_extra_sections = std::mem::take(&mut self.single_chapter_extra_sections);
        let mut listed_ranks = std::mem::replace(&mut self.listed_ranks, 0);
        let mut listed_keys = std::mem::take(&mut self.listed_keys);
        let saturated = std::mem::replace(&mut self.toc_keys_saturated, false);
        let overflow_start = self.toc_overflow_start_byte.take();
        let overflow_end = std::mem::replace(&mut self.toc_overflow_end_byte, 0);
        let overflow_initial_chapter = self.toc_overflow_initial_chapter_key.take();

        // An explicit TOC header (`目录` / `Contents`) marks the following heading run as a TOC
        // even when its entries span distinct structural ranks without repeating a rank.
        if run_has_toc_header && !has_toc && (tail.len() >= 2 || ended_by_blank_or_eof) {
            return Ok(());
        }

        // Repeated sections (`第一节`, `第二节`, ...) under a single chapter heading with no
        // explicit TOC header and no repeated named/part/chapter rank do not justify dropping
        // the chapter; preserve all sections in order up to `MAX_HEADINGS`.
        if has_toc
            && !run_has_toc_header
            && !saturated
            && rank_counts[0] <= 1
            && rank_counts[1] <= 1
            && rank_counts[2] == 1
            && rank_counts[3] >= 2
        {
            let tail_repeats_section = tail
                .iter()
                .any(|cand| listed_keys.contains(cand.key.as_str()));
            let mut emitted = 0_usize;
            for mut item in first_evicted_prefix {
                if (tail_repeats_section && item.rank == 3) || item.prose_like_chinese {
                    continue;
                }
                if self.headings.len() >= MAX_HEADINGS {
                    break;
                }
                item.joined = emitted > 0;
                self.headings.push(item);
                emitted += 1;
            }
            if !tail_repeats_section {
                for mut item in single_chapter_extra_sections {
                    if item.prose_like_chinese {
                        continue;
                    }
                    if self.headings.len() >= MAX_HEADINGS {
                        break;
                    }
                    item.joined = emitted > 0;
                    self.headings.push(item);
                    emitted += 1;
                }
            }
            for mut item in tail {
                if item.prose_like_chinese {
                    continue;
                }
                if self.headings.len() >= MAX_HEADINGS {
                    break;
                }
                item.joined = emitted > 0;
                self.headings.push(item);
                emitted += 1;
            }
            return Ok(());
        }

        if has_toc && run_has_ambiguous {
            // Separator-less Chinese prose starting with chapter numbers (`第一章讲的是渡海`,
            // `第二章讲的是渡海` + `第三章讲的是归来`) can mimic a short same-rank run.
            // Require independent TOC evidence before suppressing the opening chapter entry:
            //   1. An explicit TOC header (`目录` / `Contents`) preceded the run.
            //   2. A non-prose-like tail entry repeats a key after >= 2 distinct listed keys.
            //   3. A blank/EOF-isolated run of >= 3 title-like entries (none prose-like).
            //   4. A long run of >= 5 title-like entries (none prose-like).
            let distinct_listed_keys = listed_keys.len();
            let has_body_restart = (distinct_listed_keys >= 2 || saturated)
                && tail.iter().any(|cand| {
                    !cand.prose_like_chinese && listed_keys.contains(cand.key.as_str())
                });
            let has_isolated_toc_block =
                ended_by_blank_or_eof && run_count >= 3 && !run_has_prose_like;
            let has_long_title_run = run_count >= 5 && !run_has_prose_like;
            let has_toc_evidence = run_has_toc_header
                || has_body_restart
                || has_isolated_toc_block
                || has_long_title_run
                || saturated;

            if !has_toc_evidence {
                let mut emitted = 0_usize;
                for mut item in first_evicted_prefix {
                    if self.headings.len() >= MAX_HEADINGS {
                        break;
                    }
                    item.joined = emitted > 0;
                    self.headings.push(item);
                    emitted += 1;
                }
                for mut item in tail {
                    if item.ambiguous_chinese || self.headings.len() >= MAX_HEADINGS {
                        continue;
                    }
                    item.joined = emitted > 0;
                    self.headings.push(item);
                    emitted += 1;
                }
                return Ok(());
            }
        }

        let mut first = 0_usize;
        if has_toc {
            let mut overflow_matches: Option<std::collections::HashSet<String>> = None;
            while first < tail.len() {
                let item = &tail[first];
                let rank_bit = 1_u8 << item.rank;
                if listed_keys.contains(item.key.as_str())
                    || tail[..first].iter().any(|prev| prev.key == item.key)
                    || (listed_ranks & rank_bit) == 0
                {
                    break;
                }
                if saturated {
                    let matches = match &overflow_matches {
                        Some(found) => found,
                        None => {
                            let found = if let (Some(ctx), Some(start_byte)) =
                                (overflow_ctx, overflow_start)
                            {
                                let needles: Vec<&str> = tail[first..]
                                    .iter()
                                    .filter(|cand| !listed_keys.contains(cand.key.as_str()))
                                    .map(|cand| cand.key.as_str())
                                    .collect();
                                scan_toc_overflow_keys(
                                    ctx,
                                    start_byte,
                                    overflow_end,
                                    overflow_initial_chapter.as_deref(),
                                    &needles,
                                )?
                            } else {
                                std::collections::HashSet::new()
                            };
                            overflow_matches.insert(found)
                        }
                    };
                    if matches.contains(item.key.as_str()) {
                        break;
                    }
                }
                if listed_keys.len() < MAX_TOC_KEYS {
                    listed_keys.insert(item.key.clone());
                }
                listed_ranks |= rank_bit;
                first += 1;
            }
        }
        for (index, mut item) in tail.into_iter().skip(first).enumerate() {
            if self.headings.len() >= MAX_HEADINGS {
                break;
            }
            item.joined = index > 0;
            self.headings.push(item);
        }
        Ok(())
    }

    #[cfg(test)]
    fn finish(&mut self) {
        let _ = self.finish_with_context(None);
    }

    fn finish_with_context(
        &mut self,
        overflow_ctx: Option<&TocOverflowContext<'_>>,
    ) -> CoreResult<()> {
        if let Some(caps) = self.pending_caps.take() {
            self.push_candidate(caps);
        }
        self.flush_run_with_context(overflow_ctx, true)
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

/// Streams only the unrecorded evicted TOC byte range `[start_byte, end_byte]`
/// to test whether any of the tail keys already appeared in the TOC.
fn scan_toc_overflow_keys(
    ctx: &TocOverflowContext<'_>,
    start_byte: u64,
    end_byte: u64,
    initial_chapter_key: Option<&str>,
    needles: &[&str],
) -> CoreResult<std::collections::HashSet<String>> {
    if ctx.cancelled.load(Ordering::Acquire) {
        return Err(CoreError::StreamCancelled);
    }
    let mut found = std::collections::HashSet::new();
    if needles.is_empty() || start_byte > end_byte {
        return Ok(found);
    }
    let needle_set: std::collections::HashSet<&str> = needles.iter().copied().collect();
    let mut file = File::open(ctx.path)?;
    file.seek(SeekFrom::Start(start_byte))?;
    let mut row_start_byte = start_byte;
    let mut row_units = 0_usize;
    let mut current_line_is_whole = true;
    let mut heading_buf = String::new();
    let mut heading_overflow = false;
    let mut previous_blank = true;
    let mut pending_caps_key: Option<String> = None;
    let mut last_was_untitled_numbered = false;
    let mut current_chapter_key = initial_chapter_key.map(str::to_owned);
    let mut stopped_early = false;

    let check_line = |line_start: u64,
                      is_whole: bool,
                      is_overflow: bool,
                      buf: &str,
                      previous_blank: &mut bool,
                      pending_caps_key: &mut Option<String>,
                      last_was_untitled_numbered: &mut bool,
                      current_chapter_key: &mut Option<String>,
                      found: &mut std::collections::HashSet<String>|
     -> bool {
        if line_start > end_byte {
            return true;
        }
        if !is_whole || is_overflow {
            *pending_caps_key = None;
            *previous_blank = false;
            *last_was_untitled_numbered = false;
            *current_chapter_key = None;
            return false;
        }
        let trimmed = buf.strip_suffix('\r').unwrap_or(buf).trim();
        let blank = trimmed.is_empty();
        if let Some(caps_key) = pending_caps_key.take()
            && blank
        {
            if *last_was_untitled_numbered {
                *last_was_untitled_numbered = false;
            } else {
                *current_chapter_key = Some(caps_key.clone());
                if needle_set.contains(caps_key.as_str()) {
                    found.insert(caps_key);
                    if found.len() == needle_set.len() {
                        return true;
                    }
                }
            }
        }
        if blank {
            *previous_blank = true;
            return false;
        }
        let was_blank = *previous_blank;
        *previous_blank = false;
        if trimmed.chars().count() > MAX_HEADING_CHARS || is_toc_header_line(trimmed) {
            *last_was_untitled_numbered = false;
            *current_chapter_key = None;
            return false;
        }
        if let Some(mut matched) = match_heading_line(trimmed) {
            *last_was_untitled_numbered = true;
            match matched.rank {
                1 => *current_chapter_key = None,
                0 | 2 => *current_chapter_key = Some(matched.key.clone()),
                3 => {
                    if let Some(chapter_key) = current_chapter_key.as_deref() {
                        matched.key = format!("{chapter_key} / {}", matched.key);
                    }
                }
                _ => {}
            }
            if needle_set.contains(matched.key.as_str()) {
                found.insert(matched.key);
                if found.len() == needle_set.len() {
                    return true;
                }
            }
            return false;
        }
        if !was_blank && *last_was_untitled_numbered && is_all_caps_title(trimmed) {
            *last_was_untitled_numbered = false;
            return false;
        }
        if was_blank && is_all_caps_title(trimmed) {
            *pending_caps_key = Some(heading_key(&collapse_spaces(trimmed)));
            return false;
        }
        *last_was_untitled_numbered = false;
        *current_chapter_key = None;
        false
    };

    let stream_res = stream_text_from_offset(
        &file,
        ctx.encoding,
        ctx.decoders,
        INDEX_CHUNK_BYTES,
        start_byte,
        0,
        start_byte == 0,
        ctx.cancelled,
        |chunk| {
            let mut cursor = SpanCursor::new(&chunk);
            for (utf8_off, ch) in chunk.text.char_indices() {
                let ch_byte = cursor.source_offset_before(utf8_off);
                if ch == '\n' {
                    let next_byte = cursor.source_offset_after(utf8_off, ch.len_utf8());
                    if check_line(
                        row_start_byte,
                        current_line_is_whole,
                        heading_overflow,
                        &heading_buf,
                        &mut previous_blank,
                        &mut pending_caps_key,
                        &mut last_was_untitled_numbered,
                        &mut current_chapter_key,
                        &mut found,
                    ) {
                        stopped_early = true;
                        return Err(CoreError::StreamCancelled);
                    }
                    row_start_byte = next_byte;
                    row_units = 0;
                    current_line_is_whole = true;
                    heading_buf.clear();
                    heading_overflow = false;
                    if row_start_byte > end_byte {
                        stopped_early = true;
                        return Err(CoreError::StreamCancelled);
                    }
                    continue;
                }
                let ch_units = ch.len_utf16();
                if row_units + ch_units > MAX_ROW_UNITS {
                    if check_line(
                        row_start_byte,
                        false,
                        true,
                        "",
                        &mut previous_blank,
                        &mut pending_caps_key,
                        &mut last_was_untitled_numbered,
                        &mut current_chapter_key,
                        &mut found,
                    ) {
                        stopped_early = true;
                        return Err(CoreError::StreamCancelled);
                    }
                    row_start_byte = ch_byte;
                    row_units = 0;
                    current_line_is_whole = false;
                    heading_buf.clear();
                    heading_overflow = true;
                    if row_start_byte > end_byte {
                        stopped_early = true;
                        return Err(CoreError::StreamCancelled);
                    }
                }
                if !heading_overflow {
                    if heading_buf.len() + ch.len_utf8() <= MAX_HEADING_BUF_BYTES {
                        heading_buf.push(ch);
                    } else {
                        heading_overflow = true;
                        heading_buf.clear();
                    }
                }
                row_units += ch_units;
            }
            if chunk.is_last && row_start_byte <= end_byte {
                let _ = check_line(
                    row_start_byte,
                    current_line_is_whole,
                    heading_overflow,
                    &heading_buf,
                    &mut previous_blank,
                    &mut pending_caps_key,
                    &mut last_was_untitled_numbered,
                    &mut current_chapter_key,
                    &mut found,
                );
            }
            Ok(())
        },
    );

    match stream_res {
        Ok(_) => {}
        Err(CoreError::StreamCancelled)
            if stopped_early && !ctx.cancelled.load(Ordering::Acquire) => {}
        Err(err) => return Err(err),
    }

    if ctx.cancelled.load(Ordering::Acquire) {
        return Err(CoreError::StreamCancelled);
    }

    if let Some(caps_key) = pending_caps_key.take()
        && !last_was_untitled_numbered
        && needle_set.contains(caps_key.as_str())
    {
        found.insert(caps_key);
    }

    Ok(found)
}

fn is_toc_header_line(trimmed: &str) -> bool {
    let clean = trimmed
        .trim_end_matches([':', '：'])
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_lowercase();
    matches!(
        clean.as_str(),
        "目录" | "目 录" | "目錄" | "目 錄" | "contents" | "table of contents"
    )
}

fn is_chinese_prose_tail(after_marker: &str) -> bool {
    let trimmed = after_marker.trim();
    if trimmed.is_empty() {
        return false;
    }
    if trimmed.contains(['，', '。', '！', '？', '；', ',', ';', '!', '?']) {
        return true;
    }
    if trimmed.chars().count() > 14 {
        return true;
    }
    trimmed.chars().next().is_some_and(|ch| {
        matches!(
            ch,
            '的' | '讲'
                | '講'
                | '说'
                | '說'
                | '写'
                | '寫'
                | '是'
                | '在'
                | '里'
                | '裡'
                | '中'
                | '内'
                | '內'
                | '有'
                | '会'
                | '會'
                | '将'
                | '將'
                | '把'
                | '被'
                | '给'
                | '給'
                | '让'
                | '讓'
                | '从'
                | '從'
                | '对'
                | '對'
                | '向'
                | '与'
                | '與'
                | '和'
                | '也'
                | '都'
                | '就'
                | '又'
                | '还'
                | '還'
                | '已'
                | '曾'
                | '正'
                | '刚'
                | '剛'
                | '很'
                | '太'
                | '最'
                | '不'
                | '没'
                | '沒'
                | '未'
                | '只'
                | '才'
                | '便'
                | '则'
                | '則'
                | '却'
                | '卻'
                | '但'
                | '而'
                | '并'
                | '並'
                | '若'
                | '如'
        )
    })
}

fn collapse_spaces(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// True when text following a parsed heading numeral/name contains an inline title
/// (ignoring separator punctuation like `.`, `:`, `-`, `—`, or `)`).
fn tail_has_inline_title(tail: &str) -> bool {
    !tail
        .trim_matches(|ch: char| {
            ch.is_whitespace()
                || matches!(
                    ch,
                    '.' | ':' | '-' | '–' | '—' | ')' | '：' | '、' | '．' | '·' | '－'
                )
        })
        .is_empty()
}

fn starts_with_chinese_separator(tail: &str) -> bool {
    tail.chars().next().is_some_and(|ch| {
        ch.is_whitespace() || matches!(ch, ':' | '：' | '、' | '.' | '．' | '·' | '—' | '-' | '－')
    })
}

fn heading_key(text: &str) -> String {
    text.chars()
        .map(|ch| {
            if ch == '-' {
                ' '
            } else if ('０'..='９').contains(&ch) {
                char::from_u32(ch as u32 - '０' as u32 + '0' as u32).unwrap_or(ch)
            } else {
                ch
            }
        })
        .collect::<String>()
        .to_lowercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn is_all_caps_title(line: &str) -> bool {
    let char_count = line.chars().count();
    if !(3..=MAX_CAPS_HEADING_CHARS).contains(&char_count) {
        return false;
    }
    if line.ends_with([',', ';', '!', '?', '…', '，', '；', '！', '？', '。', '、']) {
        return false;
    }
    let mut upper_count = 0_usize;
    for ch in line.chars() {
        if ch.is_lowercase() {
            return false;
        }
        if ch.is_uppercase() {
            upper_count += 1;
        }
    }
    upper_count >= 2
}

fn chinese_number_value(text: &str) -> Option<u64> {
    let mut total = 0_u64;
    let mut section = 0_u64;
    let mut digit: Option<u64> = None;
    for ch in text.chars() {
        let d = match ch {
            '零' | '〇' => Some(0),
            '一' | '壹' => Some(1),
            '二' | '两' | '贰' => Some(2),
            '三' | '叁' => Some(3),
            '四' | '肆' => Some(4),
            '五' | '伍' => Some(5),
            '六' | '陆' => Some(6),
            '七' | '柒' => Some(7),
            '八' | '捌' => Some(8),
            '九' | '玖' => Some(9),
            _ => None,
        };
        if let Some(val) = d {
            digit = Some(val);
            continue;
        }
        let unit = match ch {
            '十' | '拾' => Some(10),
            '百' | '佰' => Some(100),
            '千' | '仟' => Some(1000),
            _ => None,
        };
        if let Some(u) = unit {
            section += digit.unwrap_or(1) * u;
            digit = None;
            continue;
        }
        if ch == '万' {
            total += (section + digit.unwrap_or(0)) * 10_000;
            section = 0;
            digit = None;
            continue;
        }
        return None;
    }
    Some(total + section + digit.unwrap_or(0))
}

fn heading_numeral_value(numeral: &str) -> Option<u64> {
    let normalized = heading_key(numeral);
    if normalized.is_empty() {
        return None;
    }
    if normalized.chars().all(|c| c.is_ascii_digit()) {
        return normalized.parse::<u64>().ok();
    }
    if normalized
        .chars()
        .all(|c| matches!(c, 'i' | 'v' | 'x' | 'l' | 'c' | 'd' | 'm'))
    {
        let roman_val = |c: char| match c {
            'i' => 1_i64,
            'v' => 5,
            'x' => 10,
            'l' => 50,
            'c' => 100,
            'd' => 500,
            'm' => 1000,
            _ => 0,
        };
        let chars: Vec<char> = normalized.chars().collect();
        let mut total = 0_i64;
        for (i, &ch) in chars.iter().enumerate() {
            let cur = roman_val(ch);
            let next = chars.get(i + 1).copied().map(roman_val).unwrap_or(0);
            total += if cur < next { -cur } else { cur };
        }
        return u64::try_from(total).ok();
    }
    let word_val = |word: &str| match word {
        "one" | "first" => Some(1_u64),
        "two" | "second" => Some(2),
        "three" | "third" => Some(3),
        "four" | "fourth" => Some(4),
        "five" | "fifth" => Some(5),
        "six" | "sixth" => Some(6),
        "seven" | "seventh" => Some(7),
        "eight" | "eighth" => Some(8),
        "nine" | "ninth" => Some(9),
        "ten" | "tenth" => Some(10),
        "eleven" => Some(11),
        "twelve" => Some(12),
        "thirteen" => Some(13),
        "fourteen" => Some(14),
        "fifteen" => Some(15),
        "sixteen" => Some(16),
        "seventeen" => Some(17),
        "eighteen" => Some(18),
        "nineteen" => Some(19),
        "twenty" => Some(20),
        "thirty" => Some(30),
        "forty" => Some(40),
        "fifty" => Some(50),
        "sixty" => Some(60),
        "seventy" => Some(70),
        "eighty" => Some(80),
        "ninety" => Some(90),
        _ => None,
    };
    let words: Vec<&str> = normalized.split_whitespace().collect();
    if words
        .iter()
        .all(|&w| w == "hundred" || word_val(w).is_some())
    {
        let mut value = 0_u64;
        for word in words {
            if word == "hundred" {
                value = value.max(1) * 100;
            } else if let Some(v) = word_val(word) {
                value += v;
            }
        }
        return Some(value);
    }
    chinese_number_value(&normalized)
}

fn match_heading_line(line: &str) -> Option<MatchedHeading> {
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
            let numeral = &rest_trimmed[..idx];
            let after_num = rest_trimmed[idx..].trim_start();
            if let Some(marker) = after_num.chars().next()
                && matches!(
                    marker,
                    '章' | '回' | '节' | '節' | '卷' | '部' | '篇' | '集'
                )
            {
                let after_marker = &after_num[marker.len_utf8()..];
                let (level, rank) = match marker {
                    '卷' | '部' | '篇' | '集' => (0_u8, 1_u8),
                    '节' | '節' => (1_u8, 3_u8),
                    _ => (1_u8, 2_u8),
                };
                let canonical_marker = if marker == '節' { '节' } else { marker };
                let num_key = heading_numeral_value(numeral)
                    .map(|v| v.to_string())
                    .unwrap_or_else(|| heading_key(numeral));
                let key = format!("第 {num_key} {canonical_marker}");
                let ambiguous_chinese =
                    !after_marker.trim().is_empty() && !starts_with_chinese_separator(after_marker);
                let prose_like_chinese = ambiguous_chinese && is_chinese_prose_tail(after_marker);
                return Some(MatchedHeading {
                    level,
                    rank,
                    label: collapse_spaces(line),
                    key,
                    has_inline_title: tail_has_inline_title(after_marker),
                    ambiguous_chinese,
                    prose_like_chinese,
                });
            }
        }
    }

    // Chinese named headings
    const CH_NAMED: &[&str] = &[
        "序章", "序言", "序", "楔子", "引子", "引言", "前言", "尾声", "尾聲", "后记", "後記",
        "番外",
    ];
    for prefix in CH_NAMED {
        if let Some(tail) = line.strip_prefix(prefix)
            && matches_chinese_after_named(tail)
        {
            return Some(MatchedHeading {
                level: 1,
                rank: 0,
                label: collapse_spaces(line),
                key: heading_key(prefix),
                has_inline_title: tail_has_inline_title(tail),
                ambiguous_chinese: false,
                prose_like_chinese: false,
            });
        }
    }

    // A line that starts in lower case is the middle of a sentence (`headings.ts`).
    if !line.chars().next().is_some_and(char::is_uppercase) {
        return None;
    }

    // English numbered: Part / Book / Volume / Vol. / Chapter / Chap.
    let (level, kind, after_kind) = if let Some(rest) = strip_ascii_word_prefix(line, "part") {
        (0_u8, "part", rest)
    } else if let Some(rest) = strip_ascii_word_prefix(line, "book") {
        (0_u8, "book", rest)
    } else if let Some(rest) =
        strip_ascii_word_prefix(line, "volume").or_else(|| strip_ascii_word_prefix(line, "vol."))
    {
        (0_u8, "volume", rest)
    } else if let Some(rest) =
        strip_ascii_word_prefix(line, "chapter").or_else(|| strip_ascii_word_prefix(line, "chap."))
    {
        (1_u8, "chapter", rest)
    } else {
        const NAMED: &[&str] = &[
            "prologue",
            "epilogue",
            "preface",
            "foreword",
            "introduction",
            "afterword",
            "interlude",
            "appendix",
        ];
        for word in NAMED {
            if let Some(prefix) = line.get(..word.len())
                && prefix.eq_ignore_ascii_case(word)
            {
                let rest = &line[word.len()..];
                if *word == "appendix"
                    && rest.starts_with(char::is_whitespace)
                    && let Some((suffix, tail)) = split_appendix_suffix(rest)
                    && matches_after_name(tail)
                {
                    let key = format!("appendix {}", suffix.to_ascii_lowercase());
                    return Some(MatchedHeading {
                        level: 1,
                        rank: 0,
                        label: collapse_spaces(line),
                        key,
                        has_inline_title: tail_has_inline_title(tail),
                        ambiguous_chinese: false,
                        prose_like_chinese: false,
                    });
                }
                if matches_after_name(rest) {
                    return Some(MatchedHeading {
                        level: 1,
                        rank: 0,
                        label: collapse_spaces(line),
                        key: (*word).to_owned(),
                        has_inline_title: tail_has_inline_title(rest),
                        ambiguous_chinese: false,
                        prose_like_chinese: false,
                    });
                }
            }
        }
        return None;
    };

    let after_num_ws = after_kind.trim_start();
    let numeral = parse_english_heading_number(after_num_ws)?;
    let after_numeral = &after_num_ws[numeral.len()..];
    let num_key = heading_numeral_value(numeral)
        .map(|v| v.to_string())
        .unwrap_or_else(|| heading_key(numeral));
    let key = format!("{kind} {num_key}");
    Some(MatchedHeading {
        level,
        rank: if level == 0 { 1 } else { 2 },
        label: collapse_spaces(line),
        key,
        has_inline_title: tail_has_inline_title(after_numeral),
        ambiguous_chinese: false,
        prose_like_chinese: false,
    })
}

fn matches_chinese_after_named(tail: &str) -> bool {
    if tail.trim().is_empty() {
        return true;
    }
    let is_sep =
        |ch: char| ch.is_whitespace() || matches!(ch, ':' | '：' | '、' | '·' | '—' | '-' | '－');
    let mut saw_sep = false;
    for ch in tail.chars() {
        if is_sep(ch) {
            saw_sep = true;
        } else {
            return saw_sep;
        }
    }
    false
}

fn strip_ascii_word_prefix<'a>(line: &'a str, word: &str) -> Option<&'a str> {
    let prefix = line.get(..word.len())?;
    if !prefix.eq_ignore_ascii_case(word) {
        return None;
    }
    let rest = &line[word.len()..];
    if rest.starts_with(char::is_whitespace) {
        Some(rest)
    } else {
        None
    }
}

fn split_appendix_suffix(rest: &str) -> Option<(&str, &str)> {
    let trimmed = rest.trim_start();
    let mut end = 0_usize;
    for (idx, ch) in trimmed.char_indices() {
        if ch.is_ascii_alphanumeric() {
            end = idx + ch.len_utf8();
        } else {
            break;
        }
    }
    if (1..=3).contains(&end) {
        Some((&trimmed[..end], &trimmed[end..]))
    } else {
        None
    }
}

/// Mirrors `AFTER_NAME` in `apps/desktop/src/features/reader/txt/headings.ts`:
/// `^(?:\s*$|\s*[.:\-–—]\s*\S.*$|\s*[.:]\s*$)`.
fn matches_after_name(tail: &str) -> bool {
    let after_ws = tail.trim_start();
    if after_ws.is_empty() {
        return true;
    }
    let Some(first) = after_ws.chars().next() else {
        return true;
    };
    if matches!(first, '.' | ':' | '-' | '–' | '—') {
        let after_sep = after_ws[first.len_utf8()..].trim_start();
        if !after_sep.is_empty() || matches!(first, '.' | ':') {
            return true;
        }
    }
    false
}

/// Unicode General Category `Lt` (`Titlecase_Letter`), matching `\p{Lt}` in `headings.ts`.
fn is_unicode_titlecase(ch: char) -> bool {
    matches!(
        ch,
        '\u{01C5}'
            | '\u{01C8}'
            | '\u{01CB}'
            | '\u{01F2}'
            | '\u{1F88}'..='\u{1F8F}'
            | '\u{1F98}'..='\u{1F9F}'
            | '\u{1FA8}'..='\u{1FAF}'
            | '\u{1FBC}'
            | '\u{1FCC}'
            | '\u{1FFC}'
    )
}

/// Mirrors `AFTER_NUMBER` in `apps/desktop/src/features/reader/txt/headings.ts`:
/// `^(?:\s*$|\s*[.:\-–—)]\s*\S.*$|\s*[.:]\s*$|\s+[\p{Lu}\p{Lt}\p{N}"“'‘(\[].*$)`.
fn matches_after_number(tail: &str) -> bool {
    let after_ws = tail.trim_start();
    if after_ws.is_empty() {
        return true;
    }
    let had_ws = after_ws.len() < tail.len();
    let Some(first) = after_ws.chars().next() else {
        return true;
    };
    if matches!(first, '.' | ':' | '-' | '–' | '—' | ')') {
        let after_sep = after_ws[first.len_utf8()..].trim_start();
        if !after_sep.is_empty() || matches!(first, '.' | ':') {
            return true;
        }
    }
    had_ws
        && (first.is_uppercase()
            || is_unicode_titlecase(first)
            || first.is_numeric()
            || matches!(first, '"' | '“' | '\'' | '‘' | '(' | '['))
}

fn take_ascii_letters(text: &str) -> &str {
    let end = text.bytes().take_while(|b| b.is_ascii_alphabetic()).count();
    &text[..end]
}

fn is_valid_single_case_roman(token: &str) -> bool {
    if token.is_empty() {
        return false;
    }
    let all_upper = token
        .bytes()
        .all(|b| matches!(b, b'M' | b'D' | b'C' | b'L' | b'X' | b'V' | b'I'));
    let all_lower = token
        .bytes()
        .all(|b| matches!(b, b'm' | b'd' | b'c' | b'l' | b'x' | b'v' | b'i'));
    if !all_upper && !all_lower {
        return false;
    }
    let lower = token.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let mut i = 0_usize;

    let mut m_count = 0_usize;
    while i < bytes.len() && bytes[i] == b'm' && m_count < 4 {
        i += 1;
        m_count += 1;
    }

    if bytes.get(i..i + 2) == Some(b"cm") || bytes.get(i..i + 2) == Some(b"cd") {
        i += 2;
    } else {
        if bytes.get(i) == Some(&b'd') {
            i += 1;
        }
        let mut c_count = 0_usize;
        while i < bytes.len() && bytes[i] == b'c' && c_count < 3 {
            i += 1;
            c_count += 1;
        }
    }

    if bytes.get(i..i + 2) == Some(b"xc") || bytes.get(i..i + 2) == Some(b"xl") {
        i += 2;
    } else {
        if bytes.get(i) == Some(&b'l') {
            i += 1;
        }
        let mut x_count = 0_usize;
        while i < bytes.len() && bytes[i] == b'x' && x_count < 3 {
            i += 1;
            x_count += 1;
        }
    }

    if bytes.get(i..i + 2) == Some(b"ix") || bytes.get(i..i + 2) == Some(b"iv") {
        i += 2;
    } else {
        if bytes.get(i) == Some(&b'v') {
            i += 1;
        }
        let mut i_count = 0_usize;
        while i < bytes.len() && bytes[i] == b'i' && i_count < 3 {
            i += 1;
            i_count += 1;
        }
    }

    i == bytes.len()
}

fn is_english_number_word(lower: &str) -> bool {
    matches!(
        lower,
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
            | "sixty"
            | "seventy"
            | "eighty"
            | "ninety"
            | "hundred"
    )
}

fn is_english_ordinal_word(lower: &str) -> bool {
    matches!(
        lower,
        "first"
            | "second"
            | "third"
            | "fourth"
            | "fifth"
            | "sixth"
            | "seventh"
            | "eighth"
            | "ninth"
            | "tenth"
            | "last"
            | "final"
    )
}

/// Parses `NUMBER` followed by `AFTER_NUMBER` from `headings.ts`:
/// Arabic digits (`1..=4`), single-case Roman numeral, compound English number words
/// (`twenty-one`, `Twenty One`, `One Hundred Twenty-Three`), or English ordinals (`First`, `Last`).
fn parse_english_heading_number(text: &str) -> Option<&str> {
    if text.is_empty() {
        return None;
    }

    // 1. Arabic digits: `\d{1,4}`
    let digit_len = text.bytes().take_while(|b| b.is_ascii_digit()).count();
    if (1..=4).contains(&digit_len) && matches_after_number(&text[digit_len..]) {
        return Some(&text[..digit_len]);
    }

    let first_word = take_ascii_letters(text);
    if first_word.is_empty() {
        return None;
    }

    // 2. Single-case well-formed Roman numeral (`XII`, `xiv`, never `Civil` or `Mix`).
    if is_valid_single_case_roman(first_word) && matches_after_number(&text[first_word.len()..]) {
        return Some(first_word);
    }

    // 3. Compound English number words: `${NUMBER_WORDS}(?:[- ]${NUMBER_WORDS})*`.
    let first_lower = first_word.to_ascii_lowercase();
    if is_english_number_word(&first_lower) {
        let mut candidates = vec![first_word.len()];
        let mut end = first_word.len();
        loop {
            let rest = &text[end..];
            let Some(&sep) = rest.as_bytes().first() else {
                break;
            };
            if sep != b' ' && sep != b'-' {
                break;
            }
            let next_word = take_ascii_letters(&rest[1..]);
            if next_word.is_empty() || !is_english_number_word(&next_word.to_ascii_lowercase()) {
                break;
            }
            end += 1 + next_word.len();
            candidates.push(end);
        }
        for cand_end in candidates.into_iter().rev() {
            if matches_after_number(&text[cand_end..]) {
                return Some(&text[..cand_end]);
            }
        }
    }

    // 4. English ordinals (`first`..`tenth`, `last`, `final`).
    if is_english_ordinal_word(&first_lower) && matches_after_number(&text[first_word.len()..]) {
        return Some(first_word);
    }

    None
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
                    match_diacritics: false,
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

    #[test]
    fn rejects_reads_resolves_slices_and_searches_after_atomic_replace_or_inplace_overwrite() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("versioned.txt");
        let v1 = "Alpha line 1\nBeta line 2\nGamma needle line 3\n";
        std::fs::write(&path, v1.as_bytes()).unwrap();

        let registry = TextWindowSessionRegistry::new();
        let decoders = DecoderRegistry::default();
        let never = AtomicBool::new(false);

        // 1. Atomic rename replacement onto the same path.
        let info1 = registry
            .open_session(&path, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();
        let staged = dir.path().join("staged.txt");
        std::fs::write(
            &staged,
            "REPLACED line 1\nREPLACED line 2\nREPLACED needle line 3\n",
        )
        .unwrap();
        std::fs::rename(&staged, &path).unwrap();

        assert!(matches!(
            registry.read_window(&info1.session_id, &decoders, 0, 10),
            Err(CoreError::SourceChanged(_))
        ));
        assert!(matches!(
            registry.resolve_offset(&info1.session_id, &decoders, 5),
            Err(CoreError::SourceChanged(_))
        ));
        assert!(matches!(
            registry.read_byte_slice(&info1.session_id, &decoders, 0, 10),
            Err(CoreError::SourceChanged(_))
        ));
        assert!(matches!(
            registry.search(
                &info1.session_id,
                &decoders,
                "needle",
                TextWindowSearchOptions {
                    case_sensitive: false,
                    whole_word: false,
                    match_diacritics: false,
                    max_matches: 10,
                },
                &never,
            ),
            Err(CoreError::SourceChanged(_))
        ));
        registry.close_session(&info1.session_id);

        // 2. Same-length in-place overwrite (without changing inode).
        let info2 = registry
            .open_session(&path, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();
        {
            use std::io::Write;
            let mut f = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
            f.seek(SeekFrom::Start(0)).unwrap();
            f.write_all(b"MODIFIED").unwrap();
            f.sync_all().unwrap();
        }
        assert!(matches!(
            registry.read_window(&info2.session_id, &decoders, 0, 10),
            Err(CoreError::SourceChanged(_))
        ));
        assert!(matches!(
            registry.resolve_offset(&info2.session_id, &decoders, 5),
            Err(CoreError::SourceChanged(_))
        ));
        assert!(matches!(
            registry.read_byte_slice(&info2.session_id, &decoders, 0, 10),
            Err(CoreError::SourceChanged(_))
        ));
        assert!(matches!(
            registry.search(
                &info2.session_id,
                &decoders,
                "REPLACED",
                TextWindowSearchOptions {
                    case_sensitive: false,
                    whole_word: false,
                    match_diacritics: false,
                    max_matches: 10,
                },
                &never,
            ),
            Err(CoreError::SourceChanged(_))
        ));
        registry.close_session(&info2.session_id);

        // 3. Expected hash mismatch on open_session_with_expected_hash rejects stale file.
        assert!(matches!(
            registry.open_session_with_expected_hash(
                &path,
                None,
                Some("0000000000000000000000000000000000000000000000000000000000000000"),
                &decoders,
                10,
                &never,
            ),
            Err(CoreError::SourceChanged(_))
        ));
    }

    #[test]
    fn byte_slice_maps_source_spans_bom_crlf_and_rejects_out_of_bounds_or_oversized() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("slice.txt");
        // BOM (3 bytes) + \xFF (1 byte -> U+FFFD, 3 UTF-8 bytes) + "ABC\r\n" + "world\n" + 70 KiB tail
        let mut bytes = Vec::new();
        bytes.extend_from_slice(b"\xEF\xBB\xBF");
        bytes.push(0xFF);
        bytes.extend_from_slice(b"ABC\r\nworld\n");
        bytes.extend_from_slice(&vec![b'x'; 70 * 1024]);
        std::fs::write(&path, &bytes).unwrap();

        let registry = TextWindowSessionRegistry::new();
        let decoders = DecoderRegistry::default();
        let never = AtomicBool::new(false);
        let info = registry
            .open_session(&path, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();

        // "ABC" starts at byte 4 (after 3-byte BOM + 1-byte 0xFF) and ends at byte 7.
        assert_eq!(
            registry
                .read_byte_slice(&info.session_id, &decoders, 4, 7)
                .unwrap(),
            "ABC"
        );
        // Including the invalid byte returns "\u{FFFD}ABC".
        assert_eq!(
            registry
                .read_byte_slice(&info.session_id, &decoders, 3, 7)
                .unwrap(),
            "\u{FFFD}ABC"
        );
        // Starting at byte 0 covers the BOM cleanly and returns "\u{FFFD}ABC\r\nworld".
        assert_eq!(
            registry
                .read_byte_slice(&info.session_id, &decoders, 0, 14)
                .unwrap(),
            "\u{FFFD}ABC\r\nworld"
        );
        // Out-of-bounds returns explicit InvalidAnchor.
        assert!(matches!(
            registry.read_byte_slice(&info.session_id, &decoders, 0, info.total_bytes + 1),
            Err(CoreError::InvalidAnchor(_))
        ));
        // Exceeding MAX_READ_SLICE_BYTES returns explicit TextSliceLimitExceeded.
        assert!(matches!(
            registry.read_byte_slice(&info.session_id, &decoders, 0, MAX_READ_SLICE_BYTES + 1),
            Err(CoreError::TextSliceLimitExceeded { .. })
        ));
    }

    #[test]
    fn folded_search_matches_diacritics_hyphens_newlines_virtual_splits_and_truncation() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("search-semantics.txt");
        let mut body = String::new();
        body.push_str("A café and a cafe\u{0301} and inter-\nnational and co\u{00AD}\noperate.\n");
        body.push_str("She said “curly” — dog.\n\n  Pack my box.\n");
        // Cross a 4,096-unit virtual row boundary inside a single long line.
        body.push_str(&"z".repeat(4092));
        body.push_str(" splitword tail\n");
        for i in 0..2005 {
            body.push_str(&format!("hit-{i} repeatedtoken\n"));
        }
        std::fs::write(&path, body.as_bytes()).unwrap();

        let registry = TextWindowSessionRegistry::new();
        let decoders = DecoderRegistry::default();
        let never = AtomicBool::new(false);
        let info = registry
            .open_session(&path, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();

        // Diacritics off: "cafe" matches both "café" and decomposed "cafe\u{0301}".
        let folded_cafe = registry
            .search(
                &info.session_id,
                &decoders,
                "cafe",
                TextWindowSearchOptions {
                    case_sensitive: false,
                    whole_word: true,
                    match_diacritics: false,
                    max_matches: 100,
                },
                &never,
            )
            .unwrap();
        assert_eq!(folded_cafe.matches.len(), 2);
        for m in &folded_cafe.matches {
            if let AnchorLocation::Txt {
                start_byte_offset,
                end_byte_offset,
                ..
            } = m.anchor
            {
                let slice = &body[start_byte_offset as usize..end_byte_offset as usize];
                assert!(slice == "café" || slice == "cafe\u{0301}", "got {slice:?}");
            }
        }

        // Diacritics on: "cafe" matches 0; "café" matches both NFC "café" and NFD "cafe\u{0301}".
        let strict_cafe = registry
            .search(
                &info.session_id,
                &decoders,
                "cafe",
                TextWindowSearchOptions {
                    case_sensitive: false,
                    whole_word: true,
                    match_diacritics: true,
                    max_matches: 100,
                },
                &never,
            )
            .unwrap();
        assert_eq!(strict_cafe.matches.len(), 0);
        let strict_accented = registry
            .search(
                &info.session_id,
                &decoders,
                "café",
                TextWindowSearchOptions {
                    case_sensitive: false,
                    whole_word: true,
                    match_diacritics: true,
                    max_matches: 100,
                },
                &never,
            )
            .unwrap();
        assert_eq!(strict_accented.matches.len(), 2);

        // Cross-line hyphenation & soft-hyphen joining.
        let intl = registry
            .search(
                &info.session_id,
                &decoders,
                "international",
                TextWindowSearchOptions {
                    case_sensitive: false,
                    whole_word: true,
                    match_diacritics: false,
                    max_matches: 10,
                },
                &never,
            )
            .unwrap();
        assert_eq!(intl.matches.len(), 1);
        if let AnchorLocation::Txt {
            start_byte_offset,
            end_byte_offset,
            ..
        } = intl.matches[0].anchor
        {
            assert_eq!(
                &body[start_byte_offset as usize..end_byte_offset as usize],
                "inter-\nnational"
            );
        }

        let coop = registry
            .search(
                &info.session_id,
                &decoders,
                "cooperate",
                TextWindowSearchOptions {
                    case_sensitive: false,
                    whole_word: true,
                    match_diacritics: false,
                    max_matches: 10,
                },
                &never,
            )
            .unwrap();
        assert_eq!(coop.matches.len(), 1);

        // Quotes, dashes, and blank-line phrase wrapping.
        let phrase = registry
            .search(
                &info.session_id,
                &decoders,
                "\"curly\" - dog. Pack",
                TextWindowSearchOptions {
                    case_sensitive: false,
                    whole_word: false,
                    match_diacritics: false,
                    max_matches: 10,
                },
                &never,
            )
            .unwrap();
        assert_eq!(phrase.matches.len(), 1);
        if let AnchorLocation::Txt {
            start_byte_offset,
            end_byte_offset,
            ..
        } = phrase.matches[0].anchor
        {
            assert_eq!(
                &body[start_byte_offset as usize..end_byte_offset as usize],
                "“curly” — dog.\n\n  Pack"
            );
        }

        // Cross-4096-unit virtual split match.
        let split = registry
            .search(
                &info.session_id,
                &decoders,
                "splitword",
                TextWindowSearchOptions {
                    case_sensitive: false,
                    whole_word: true,
                    match_diacritics: false,
                    max_matches: 10,
                },
                &never,
            )
            .unwrap();
        assert_eq!(split.matches.len(), 1);
        assert_eq!(split.matches[0].match_text, "splitword");

        // > 2,000 hits reports truncated: true at DEFAULT_MAX_SEARCH_MATCHES.
        let many = registry
            .search(
                &info.session_id,
                &decoders,
                "repeatedtoken",
                TextWindowSearchOptions {
                    case_sensitive: false,
                    whole_word: true,
                    match_diacritics: false,
                    max_matches: DEFAULT_MAX_SEARCH_MATCHES,
                },
                &never,
            )
            .unwrap();
        assert!(many.truncated);
        assert_eq!(many.matches.len(), DEFAULT_MAX_SEARCH_MATCHES);
    }

    #[test]
    fn cjk_multibyte_streaming_search_never_slices_across_utf8_boundaries() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("cjk-repeat.txt");
        // Exceeds STREAM_BUFFER_FLUSH_BYTES and SEARCH_CHUNK_BYTES with 3-byte UTF-8 chars.
        let mut body = "中".repeat(400_000);
        body.push_str("tailMarker");
        std::fs::write(&path, body.as_bytes()).unwrap();

        let registry = TextWindowSessionRegistry::new();
        let decoders = DecoderRegistry::default();
        let never = AtomicBool::new(false);
        let info = registry
            .open_session(&path, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();

        // `qlen = 2` -> tail_keep = 1 inside 3-byte '中'; must not panic.
        let miss = registry
            .search(
                &info.session_id,
                &decoders,
                "zz",
                TextWindowSearchOptions {
                    case_sensitive: false,
                    whole_word: false,
                    match_diacritics: false,
                    max_matches: 100,
                },
                &never,
            )
            .unwrap();
        assert!(miss.matches.is_empty());

        let hit = registry
            .search(
                &info.session_id,
                &decoders,
                "中tailmarker",
                TextWindowSearchOptions {
                    case_sensitive: false,
                    whole_word: false,
                    match_diacritics: false,
                    max_matches: 100,
                },
                &never,
            )
            .unwrap();
        assert_eq!(hit.matches.len(), 1);
    }

    #[test]
    fn soft_hyphen_and_mark_runs_keep_searcher_buffers_strictly_bounded() {
        let mut searcher = StreamingSearcher::new("ab".into(), false, false, false, 10);
        // 1 MiB of soft hyphens, combining marks, and whitespace without flushing folded text.
        for i in 0..400_000_u64 {
            searcher.push_char(SOFT_HYPHEN, i * 2, i * 2 + 2, 0, 0);
        }
        assert!(
            searcher.orig.len() < 4096,
            "orig grew unexpectedly: {}",
            searcher.orig.len()
        );

        searcher.push_char('a', 800_000, 800_001, 0, 0);
        for i in 0..100_000_u64 {
            searcher.push_char('\u{0301}', 800_001 + i * 2, 800_003 + i * 2, 0, 0);
        }
        assert!(searcher.pending_marks.len() <= MAX_PENDING_MARKS);
        assert!(searcher.orig.len() < 4096);

        for i in 0..100_000_u64 {
            let base = 1_000_001 + i * 2;
            searcher.push_char(SOFT_HYPHEN, base, base + 2, 0, 0);
        }
        searcher.push_char('b', 1_200_001, 1_200_002, 0, 0);
        searcher.finish();

        assert_eq!(searcher.matches.len(), 1);
        assert!(searcher.orig.len() < 4096);
    }

    #[test]
    fn ascii_fast_skip_matches_cross_chunk_boundaries_identically_to_slow_path() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("ascii-chunk-boundary.txt");
        let mut body = String::new();
        // Put plain prose in chunk 0, then place `inter-\nnational` across the 256 KiB boundary.
        let line = "The quick brown fox jumps over the lazy dog 0123456789.\n";
        while body.len() + 6 < SEARCH_CHUNK_BYTES {
            body.push_str(line);
        }
        while body.len() + "inter-\n".len() < SEARCH_CHUNK_BYTES {
            body.push('x');
        }
        body.push_str("inter-\nnational ");
        // Also place a cross-4096-unit split inside a second 256 KiB chunk.
        body.push_str(&"a".repeat(SEARCH_CHUNK_BYTES));
        body.push_str(&"z".repeat(4092));
        body.push_str(" splitword tail\n");
        std::fs::write(&path, body.as_bytes()).unwrap();

        let registry = TextWindowSessionRegistry::new();
        let decoders = DecoderRegistry::default();
        let never = AtomicBool::new(false);
        let info = registry
            .open_session(&path, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();

        let miss = registry
            .search(
                &info.session_id,
                &decoders,
                "qqqqqqqq",
                TextWindowSearchOptions {
                    case_sensitive: false,
                    whole_word: false,
                    match_diacritics: false,
                    max_matches: 10,
                },
                &never,
            )
            .unwrap();
        assert!(miss.matches.is_empty());

        let cross_boundary = registry
            .search(
                &info.session_id,
                &decoders,
                "international",
                TextWindowSearchOptions {
                    case_sensitive: false,
                    whole_word: true,
                    match_diacritics: false,
                    max_matches: 10,
                },
                &never,
            )
            .unwrap();
        assert_eq!(cross_boundary.matches.len(), 1);
        if let AnchorLocation::Txt {
            start_byte_offset,
            end_byte_offset,
            ..
        } = cross_boundary.matches[0].anchor
        {
            assert_eq!(
                &body[start_byte_offset as usize..end_byte_offset as usize],
                "inter-\nnational"
            );
        }

        let split = registry
            .search(
                &info.session_id,
                &decoders,
                "splitword",
                TextWindowSearchOptions {
                    case_sensitive: false,
                    whole_word: true,
                    match_diacritics: false,
                    max_matches: 10,
                },
                &never,
            )
            .unwrap();
        assert_eq!(split.matches.len(), 1);
        assert_eq!(split.matches[0].match_text, "splitword");
    }

    #[test]
    fn whole_word_ascii_fast_path_filters_in_word_false_hits_cross_chunk_and_punctuation() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("whole-word-boundaries.txt");
        let mut body = String::new();
        // Chunk 0: dense in-word false hits (`weather`, `feathers`, `eathers`), including
        // `weather` covering the entire fast-skip `cut_byte` tail zone so any mid-word
        // split (`w|eather`) is verified not to trigger a false whole-word hit, plus
        // exact chunk-end right-context deferral (`eather` ending at `SEARCH_CHUNK_BYTES - 1`
        // followed by `s` across chunk 1 -> rejected as `eathers`).
        let line = "The weather brings feathers and eathers every morning.\n";
        while body.len() + line.len() + 96 < SEARCH_CHUNK_BYTES {
            body.push_str(line);
        }
        while body.len() + "weather ".len() + " eather".len() + 1 < SEARCH_CHUNK_BYTES {
            body.push_str("weather ");
        }
        while body.len() + " eather".len() + 1 < SEARCH_CHUNK_BYTES {
            body.push('x');
        }
        body.push_str(" eather");
        // Byte at `SEARCH_CHUNK_BYTES - 1` is 's' (turns `eather` into `eathers` -> must NOT match).
        body.push('s');
        body.push_str(" after-false-boundary.\n");

        // Chunk 1: dense `weather`, plus exact chunk-end true match deferred across chunk 2
        // (` eather` ending right at `2 * SEARCH_CHUNK_BYTES - 1`, followed by `,` at start of chunk 2).
        while body.len() + line.len() + 32 < 2 * SEARCH_CHUNK_BYTES {
            body.push_str(line);
        }
        while body.len() + " eather".len() + 1 < 2 * SEARCH_CHUNK_BYTES {
            body.push('y');
        }
        let cross_hit_start = body.len() + 1;
        body.push_str(" eather");
        let cross_hit_end = body.len();
        // Byte at `2 * SEARCH_CHUNK_BYTES - 1` is ',' (punctuation right boundary -> MUST match).
        body.push(',');
        body.push_str(" next chunk prose.\n");

        // Chunk 2: punctuation boundaries `(eather)` and `foo-eather.` plus near-EOF hit.
        while body.len() + line.len() + 64 < 3 * SEARCH_CHUNK_BYTES {
            body.push_str(line);
        }
        let paren_hit_start = body.len() + 1;
        body.push_str("(eather) ");
        let paren_hit_end = paren_hit_start + "eather".len();
        let dash_hit_start = body.len() + "foo-".len();
        body.push_str("foo-eather.\n");
        let dash_hit_end = dash_hit_start + "eather".len();
        body.push_str("weather near eof ");
        let eof_hit_start = body.len();
        body.push_str("eather");
        let eof_hit_end = body.len();

        std::fs::write(&path, body.as_bytes()).unwrap();

        let registry = TextWindowSessionRegistry::new();
        let decoders = DecoderRegistry::default();
        let never = AtomicBool::new(false);
        let info = registry
            .open_session(&path, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();

        // Ordinary no-match on the same large file.
        let plain_miss = registry
            .search(
                &info.session_id,
                &decoders,
                "absenttoken",
                TextWindowSearchOptions {
                    case_sensitive: false,
                    whole_word: false,
                    match_diacritics: false,
                    max_matches: 100,
                },
                &never,
            )
            .unwrap();
        assert!(plain_miss.matches.is_empty());

        // Whole-word search for `eather`: rejects all `weather`/`feathers`/`eathers`
        // including the chunk-0/1 split `eather|s`, and returns the 4 true boundary hits.
        let ww = registry
            .search(
                &info.session_id,
                &decoders,
                "eather",
                TextWindowSearchOptions {
                    case_sensitive: false,
                    whole_word: true,
                    match_diacritics: false,
                    max_matches: 100,
                },
                &never,
            )
            .unwrap();
        let got: Vec<(u64, u64)> = ww
            .matches
            .iter()
            .map(|m| match m.anchor {
                AnchorLocation::Txt {
                    start_byte_offset,
                    end_byte_offset,
                    ..
                } => (start_byte_offset, end_byte_offset),
                _ => panic!("expected txt anchor"),
            })
            .collect();
        assert_eq!(
            got,
            vec![
                (cross_hit_start as u64, cross_hit_end as u64),
                (paren_hit_start as u64, paren_hit_end as u64),
                (dash_hit_start as u64, dash_hit_end as u64),
                (eof_hit_start as u64, eof_hit_end as u64),
            ]
        );

        // Whole-word no-match (`other` inside `weather`? Use `eath` inside `weather`/`feathers`/`eather`).
        let ww_miss = registry
            .search(
                &info.session_id,
                &decoders,
                "eath",
                TextWindowSearchOptions {
                    case_sensitive: false,
                    whole_word: true,
                    match_diacritics: false,
                    max_matches: 100,
                },
                &never,
            )
            .unwrap();
        assert!(ww_miss.matches.is_empty());
    }

    #[test]
    fn txt_search_contract_matches_expected_lines_and_source_bytes() {
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct ExpectedAnchor {
            line_index: u64,
            start_byte_offset: u64,
            end_byte_offset: u64,
        }

        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct ContractQuery {
            query: String,
            case_sensitive: bool,
            whole_word: bool,
            match_diacritics: bool,
            expected: Vec<ExpectedAnchor>,
        }

        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct ContractCase {
            name: String,
            source_hex: String,
            queries: Vec<ContractQuery>,
        }

        let cases: Vec<ContractCase> =
            serde_json::from_str(include_str!("../../../fixtures/contract/txt-search.json"))
                .unwrap();
        let dir = tempfile::tempdir().unwrap();
        let registry = TextWindowSessionRegistry::new();
        let decoders = DecoderRegistry::default();
        let never = AtomicBool::new(false);

        for case in cases {
            let bytes: Vec<u8> = case
                .source_hex
                .as_bytes()
                .as_chunks::<2>()
                .0
                .iter()
                .map(|pair| u8::from_str_radix(std::str::from_utf8(pair).unwrap(), 16).unwrap())
                .collect();
            let path = dir.path().join(format!("{}.txt", case.name));
            std::fs::write(&path, &bytes).unwrap();
            let info = registry
                .open_session(&path, None, &decoders, 1, &never)
                .unwrap()
                .unwrap();

            for q in case.queries {
                let res = registry
                    .search(
                        &info.session_id,
                        &decoders,
                        &q.query,
                        TextWindowSearchOptions {
                            case_sensitive: q.case_sensitive,
                            whole_word: q.whole_word,
                            match_diacritics: q.match_diacritics,
                            max_matches: 100,
                        },
                        &never,
                    )
                    .unwrap();
                let actual: Vec<(u64, u64, u64)> = res
                    .matches
                    .iter()
                    .map(|m| match m.anchor {
                        AnchorLocation::Txt {
                            line_index,
                            start_byte_offset,
                            end_byte_offset,
                        } => (line_index, start_byte_offset, end_byte_offset),
                        _ => panic!("expected txt anchor"),
                    })
                    .collect();
                let expected: Vec<(u64, u64, u64)> = q
                    .expected
                    .iter()
                    .map(|a| (a.line_index, a.start_byte_offset, a.end_byte_offset))
                    .collect();
                assert_eq!(
                    actual, expected,
                    "contract case `{}` query {:?}",
                    case.name, q.query
                );
            }
            registry.close_session(&info.session_id);
        }
    }

    #[test]
    fn greek_final_sigma_resolves_across_chunk_boundaries_and_punctuation() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("greek-cross-chunk.txt");
        let mut body = String::new();

        // Chunk 0 -> Chunk 1 boundary: `ΚΌΣΜΟΣ` ends right at `SEARCH_CHUNK_BYTES`,
        // followed by `\n` at start of Chunk 1 -> final `ς` (matches `κόσμος`).
        let word = "ΚΌΣΜΟΣ";
        while body.len() + word.len() < SEARCH_CHUNK_BYTES {
            body.push('x');
        }
        body.truncate(SEARCH_CHUNK_BYTES - word.len());
        let hit1_start = body.len();
        body.push_str(word);
        let hit1_end = body.len();
        body.push('\n');

        // Chunk 1 -> Chunk 2 boundary: `ΚΌΣΜΟΣ.` ends right at `2 * SEARCH_CHUNK_BYTES`,
        // followed by ` ` at start of Chunk 2 -> period is Case_Ignorable followed by non-Cased -> final `ς`.
        let word_dot = "ΚΌΣΜΟΣ.";
        while body.len() + word_dot.len() < 2 * SEARCH_CHUNK_BYTES {
            body.push('y');
        }
        body.truncate(2 * SEARCH_CHUNK_BYTES - word_dot.len());
        let hit2_start = body.len();
        body.push_str(word);
        let hit2_end = body.len();
        body.push('.');
        body.push_str(" tail\n");

        // Chunk 2 -> Chunk 3 boundary: `ΚΌΣΜΟΣ.` ends right at `3 * SEARCH_CHUNK_BYTES`,
        // followed by `Α` at start of Chunk 3 -> period followed by Cased -> medial `σ` (must NOT match `κόσμος`).
        while body.len() + word_dot.len() < 3 * SEARCH_CHUNK_BYTES {
            body.push('z');
        }
        body.truncate(3 * SEARCH_CHUNK_BYTES - word_dot.len());
        let medial_start = body.len();
        body.push_str("ΚΌΣΜΟΣ.");
        body.push('Α');
        let medial_end = body.len();
        body.push('\n');

        std::fs::write(&path, body.as_bytes()).unwrap();

        let registry = TextWindowSessionRegistry::new();
        let decoders = DecoderRegistry::default();
        let never = AtomicBool::new(false);
        let info = registry
            .open_session(&path, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();

        let final_hits = registry
            .search(
                &info.session_id,
                &decoders,
                "κόσμος",
                TextWindowSearchOptions {
                    case_sensitive: false,
                    whole_word: false,
                    match_diacritics: false,
                    max_matches: 100,
                },
                &never,
            )
            .unwrap();
        let got: Vec<(u64, u64)> = final_hits
            .matches
            .iter()
            .map(|m| match m.anchor {
                AnchorLocation::Txt {
                    start_byte_offset,
                    end_byte_offset,
                    ..
                } => (start_byte_offset, end_byte_offset),
                _ => panic!("expected txt anchor"),
            })
            .collect();
        assert_eq!(
            got,
            vec![
                (hit1_start as u64, hit1_end as u64),
                (hit2_start as u64, hit2_end as u64),
            ]
        );

        let medial_hits = registry
            .search(
                &info.session_id,
                &decoders,
                "κόσμοσ.α",
                TextWindowSearchOptions {
                    case_sensitive: false,
                    whole_word: false,
                    match_diacritics: false,
                    max_matches: 100,
                },
                &never,
            )
            .unwrap();
        assert_eq!(medial_hits.matches.len(), 1);
        assert_eq!(
            medial_hits.matches[0].anchor,
            AnchorLocation::Txt {
                start_byte_offset: medial_start as u64,
                end_byte_offset: medial_end as u64,
                line_index: 2,
            }
        );
    }

    #[test]
    #[ignore = "large-file perf/memory verification"]
    fn large_file_search_repro_perf_and_memory() {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let decoders = DecoderRegistry::default();
        let registry = TextWindowSessionRegistry::new();
        let never = AtomicBool::new(false);

        let write_repeated = |path: &Path, pattern: &[u8], repeats: usize| {
            let mut w = std::io::BufWriter::with_capacity(64 * 1024, File::create(path).unwrap());
            let mut block = Vec::with_capacity(64 * 1024);
            let per_block = (64 * 1024 / pattern.len()).max(1);
            for _ in 0..per_block {
                block.extend_from_slice(pattern);
            }
            let mut left = repeats;
            while left >= per_block {
                w.write_all(&block).unwrap();
                left -= per_block;
            }
            for _ in 0..left {
                w.write_all(pattern).unwrap();
            }
            w.flush().unwrap();
        };

        // 1. ~32.2 MiB repeating CJK '中', searching "zz".
        let cjk_path = dir.path().join("cjk32m.txt");
        write_repeated(&cjk_path, "中".as_bytes(), 11_250_000);
        let cjk_info = registry
            .open_session(&cjk_path, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();
        let t_cjk = std::time::Instant::now();
        let cjk_res = registry
            .search(
                &cjk_info.session_id,
                &decoders,
                "zz",
                TextWindowSearchOptions {
                    case_sensitive: false,
                    whole_word: false,
                    match_diacritics: false,
                    max_matches: DEFAULT_MAX_SEARCH_MATCHES,
                },
                &never,
            )
            .unwrap();
        assert!(cjk_res.matches.is_empty());
        eprintln!("cjk32m elapsed: {:?}", t_cjk.elapsed());
        registry.close_session(&cjk_info.session_id);

        // 2. 128 MiB soft-hyphen sample, searching "zz".
        let shy_path = dir.path().join("shy128m.txt");
        write_repeated(&shy_path, "\u{00AD}".as_bytes(), 64 * 1024 * 1024);
        let shy_info = registry
            .open_session(&shy_path, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();
        let t_shy = std::time::Instant::now();
        let shy_res = registry
            .search(
                &shy_info.session_id,
                &decoders,
                "zz",
                TextWindowSearchOptions {
                    case_sensitive: false,
                    whole_word: false,
                    match_diacritics: false,
                    max_matches: DEFAULT_MAX_SEARCH_MATCHES,
                },
                &never,
            )
            .unwrap();
        assert!(shy_res.matches.is_empty());
        eprintln!("shy128m elapsed: {:?}", t_shy.elapsed());
        registry.close_session(&shy_info.session_id);

        // 3. ~131 MiB ASCII file with repeated `weather` + near-EOF hit:
        // measure raw SHA-256, ordinary no-match, whole-word no-match (`eather`), and near-EOF hit.
        let ascii_path = dir.path().join("ascii131m.txt");
        {
            let mut w =
                std::io::BufWriter::with_capacity(64 * 1024, File::create(&ascii_path).unwrap());
            let pattern = b"The weather brings mild weather and clear weather 01234.\n";
            let mut block = Vec::with_capacity(64 * 1024);
            let per_block = (64 * 1024 / pattern.len()).max(1);
            for _ in 0..per_block {
                block.extend_from_slice(pattern);
            }
            let mut left = 2_350_000_usize;
            while left >= per_block {
                w.write_all(&block).unwrap();
                left -= per_block;
            }
            for _ in 0..left {
                w.write_all(pattern).unwrap();
            }
            w.write_all(b"tail neareofmarker\n").unwrap();
            w.flush().unwrap();
        }
        let t_hash = std::time::Instant::now();
        let _ = crate::fs_reader::hash_file(&ascii_path).unwrap();
        eprintln!("ascii131m hash_file only: {:?}", t_hash.elapsed());

        let ascii_info = registry
            .open_session(&ascii_path, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();
        let t_ascii_miss = std::time::Instant::now();
        let ascii_miss = registry
            .search(
                &ascii_info.session_id,
                &decoders,
                "zzzzzzzz",
                TextWindowSearchOptions {
                    case_sensitive: false,
                    whole_word: false,
                    match_diacritics: false,
                    max_matches: DEFAULT_MAX_SEARCH_MATCHES,
                },
                &never,
            )
            .unwrap();
        assert!(ascii_miss.matches.is_empty());
        eprintln!(
            "ascii131m plain no-match (rare probe): {:?}",
            t_ascii_miss.elapsed()
        );

        let t_ascii_common_miss = std::time::Instant::now();
        let ascii_common_miss = registry
            .search(
                &ascii_info.session_id,
                &decoders,
                "mildclear",
                TextWindowSearchOptions {
                    case_sensitive: false,
                    whole_word: false,
                    match_diacritics: false,
                    max_matches: DEFAULT_MAX_SEARCH_MATCHES,
                },
                &never,
            )
            .unwrap();
        assert!(ascii_common_miss.matches.is_empty());
        eprintln!(
            "ascii131m plain no-match (common letters): {:?}",
            t_ascii_common_miss.elapsed()
        );

        let t_ascii_ww = std::time::Instant::now();
        let ascii_ww = registry
            .search(
                &ascii_info.session_id,
                &decoders,
                "eather",
                TextWindowSearchOptions {
                    case_sensitive: false,
                    whole_word: true,
                    match_diacritics: false,
                    max_matches: DEFAULT_MAX_SEARCH_MATCHES,
                },
                &never,
            )
            .unwrap();
        assert!(ascii_ww.matches.is_empty());
        eprintln!(
            "ascii131m whole-word eather in weather: {:?}",
            t_ascii_ww.elapsed()
        );

        let t_ascii_eof = std::time::Instant::now();
        let ascii_eof = registry
            .search(
                &ascii_info.session_id,
                &decoders,
                "neareofmarker",
                TextWindowSearchOptions {
                    case_sensitive: false,
                    whole_word: true,
                    match_diacritics: false,
                    max_matches: DEFAULT_MAX_SEARCH_MATCHES,
                },
                &never,
            )
            .unwrap();
        assert_eq!(ascii_eof.matches.len(), 1);
        eprintln!("ascii131m near-EOF hit: {:?}", t_ascii_eof.elapsed());
    }

    #[test]
    fn heading_scanner_handles_long_ascii_and_cjk_paragraphs_without_collapsing_chapters() {
        let dir = tempfile::tempdir().unwrap();
        let registry = TextWindowSessionRegistry::new();
        let decoders = DecoderRegistry::default();
        let never = AtomicBool::new(false);

        let long_ascii = "This is a normal novel paragraph that easily exceeds both the 160-byte and 256-byte heading buffer limits because real-world prose paragraphs contain several sentences of narrative text describing scenes, dialogue, and characters in rich detail over hundreds of bytes.";
        assert!(long_ascii.len() > 260);
        let long_cjk = "这是一段正常的中文小说正文段落，字数超过一百个汉字，因此在UTF-8编码下字节数轻松超过三百字节。窗口化大文本索引器必须把这样的正常段落识别为正文，而不是空行，这样后续章节才不会被错误地标记为joined并折叠在一起。";
        assert!(long_cjk.len() > 300);

        // 1. ASCII paragraphs (> 260 bytes) between chapters and after a Part+Chapter stack.
        let ascii_path = dir.path().join("long_ascii.txt");
        let ascii_body = format!(
            "Part I\n\nChapter 1: Departure\n\n{long_ascii}\n\nChapter 2: Storm\n\n{long_ascii}\n\nChapter 3: Harbor\n\n{long_ascii}\n"
        );
        std::fs::write(&ascii_path, ascii_body.as_bytes()).unwrap();
        let ascii_info = registry
            .open_session(&ascii_path, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();
        let ascii_summary: Vec<(&str, u8, bool)> = ascii_info
            .headings
            .iter()
            .map(|h| (h.label.as_str(), h.level, h.joined))
            .collect();
        assert_eq!(
            ascii_summary,
            vec![
                ("Part I", 0, false),
                ("Chapter 1: Departure", 1, true),
                ("Chapter 2: Storm", 1, false),
                ("Chapter 3: Harbor", 1, false),
            ]
        );

        // 2. CJK paragraphs (> 300 UTF-8 bytes) between chapters.
        let cjk_path = dir.path().join("long_cjk.txt");
        let cjk_body = format!(
            "第一卷 潜龙\n\n第一章 少年\n\n{long_cjk}\n\n第二章 远行\n\n{long_cjk}\n\n第三章 归来\n\n{long_cjk}\n"
        );
        std::fs::write(&cjk_path, cjk_body.as_bytes()).unwrap();
        let cjk_info = registry
            .open_session(&cjk_path, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();
        let cjk_summary: Vec<(&str, u8, bool)> = cjk_info
            .headings
            .iter()
            .map(|h| (h.label.as_str(), h.level, h.joined))
            .collect();
        assert_eq!(
            cjk_summary,
            vec![
                ("第一卷 潜龙", 0, false),
                ("第一章 少年", 1, true),
                ("第二章 远行", 1, false),
                ("第三章 归来", 1, false),
            ]
        );
    }

    #[test]
    fn heading_scanner_does_not_promote_all_caps_adjacent_to_long_prose_or_wrapped_rows() {
        let dir = tempfile::tempdir().unwrap();
        let registry = TextWindowSessionRegistry::new();
        let decoders = DecoderRegistry::default();
        let never = AtomicBool::new(false);

        let long_ascii = "a".repeat(300);
        let long_cjk = "风".repeat(120); // 360 UTF-8 bytes
        let wrapped_ascii = "w".repeat(MAX_ROW_UNITS + 500);
        let wrapped_cjk = "山".repeat(MAX_ROW_UNITS + 200);

        let path = dir.path().join("all_caps_and_wrapped.txt");
        let body = format!(
            concat!(
                "Chapter 1\n",
                "\n",
                "NOT A HEADING BEFORE LONG ASCII\n",
                "{long_ascii}\n",
                "\n",
                "NOT A HEADING BEFORE LONG CJK\n",
                "{long_cjk}\n",
                "\n",
                "NOT A HEADING BEFORE WRAPPED ASCII\n",
                "{wrapped_ascii}\n",
                "\n",
                "Chapter 2\n",
                "{wrapped_cjk}\n",
                "\n",
                "GENUINE STANDALONE HEADING\n",
                "\n",
                "{long_ascii}\n",
                "\n",
                "CHAPTER III\n",
                "\n",
                "THE RETURN\n",
                "\n",
                "{long_ascii}\n",
            ),
            long_ascii = long_ascii,
            long_cjk = long_cjk,
            wrapped_ascii = wrapped_ascii,
            wrapped_cjk = wrapped_cjk,
        );
        std::fs::write(&path, body.as_bytes()).unwrap();

        let info = registry
            .open_session(&path, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();
        let summary: Vec<(&str, u8, bool)> = info
            .headings
            .iter()
            .map(|h| (h.label.as_str(), h.level, h.joined))
            .collect();
        assert_eq!(
            summary,
            vec![
                ("Chapter 1", 1, false),
                ("Chapter 2", 1, false),
                ("GENUINE STANDALONE HEADING", 1, false),
                ("CHAPTER III: THE RETURN", 1, false),
            ]
        );

        // Long paragraph at EOF without a trailing newline must still count as prose (not blank).
        let eof_path = dir.path().join("all_caps_eof_long_prose.txt");
        let eof_body = format!("Chapter 1\n\nNOT A HEADING AT EOF\n{long_ascii}");
        std::fs::write(&eof_path, eof_body.as_bytes()).unwrap();
        let eof_info = registry
            .open_session(&eof_path, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();
        let eof_summary: Vec<(&str, bool)> = eof_info
            .headings
            .iter()
            .map(|h| (h.label.as_str(), h.joined))
            .collect();
        assert_eq!(eof_summary, vec![("Chapter 1", false)]);
    }

    #[test]
    fn heading_scanner_suppresses_front_matter_toc_blocks_matching_headings_ts() {
        let dir = tempfile::tempdir().unwrap();
        let registry = TextWindowSessionRegistry::new();
        let decoders = DecoderRegistry::default();
        let never = AtomicBool::new(false);

        let long_prose = "It was a dark and stormy night across the northern coast, and the rain fell in relentless torrents against the lighthouse windows while the keeper tended the brass lamp and logged the passing vessels in the ledger.";
        assert!(long_prose.len() > 200);

        // 1. Front-matter TOC separated from the real chapters by a dedication paragraph.
        let path1 = dir.path().join("toc_with_dedication.txt");
        let body1 = format!(
            "Chapter 1. Loomings\nChapter 2. The Carpet-Bag\nChapter 3. The Spouter-Inn\n\nFor my father, who never read past the first page.\n\nChapter 1. Loomings\n\n{long_prose}\n\nChapter 2. The Carpet-Bag\n\n{long_prose}\n"
        );
        std::fs::write(&path1, body1.as_bytes()).unwrap();
        let info1 = registry
            .open_session(&path1, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();
        let summary1: Vec<(u64, &str, bool)> = info1
            .headings
            .iter()
            .map(|h| (h.row, h.label.as_str(), h.joined))
            .collect();
        assert_eq!(
            summary1,
            vec![
                (6, "Chapter 1. Loomings", false),
                (10, "Chapter 2. The Carpet-Bag", false),
            ]
        );

        // 2. Front-matter TOC immediately followed by real Part+Chapter (with numeral equivalence).
        let path2 = dir.path().join("toc_direct_into_body.txt");
        let body2 = format!(
            "Part 1\nChapter 1\nChapter 2\nChapter 3\n\nPART ONE\n\nCHAPTER I\n\n{long_prose}\n\nCHAPTER II\n\n{long_prose}\n"
        );
        std::fs::write(&path2, body2.as_bytes()).unwrap();
        let info2 = registry
            .open_session(&path2, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();
        let summary2: Vec<(u64, &str, u8, bool)> = info2
            .headings
            .iter()
            .map(|h| (h.row, h.label.as_str(), h.level, h.joined))
            .collect();
        assert_eq!(
            summary2,
            vec![
                (5, "PART ONE", 0, false),
                (7, "CHAPTER I", 1, true),
                (11, "CHAPTER II", 1, false),
            ]
        );

        // 3. TOC block at EOF with no trailing prose is suppressed by finish().
        let path3 = dir.path().join("toc_at_eof.txt");
        let body3 = format!("{long_prose}\n\nChapter 1\nChapter 2\nChapter 3\n");
        std::fs::write(&path3, body3.as_bytes()).unwrap();
        let info3 = registry
            .open_session(&path3, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();
        assert!(info3.headings.is_empty());
    }

    #[test]
    fn heading_scanner_validates_after_number_and_preserves_chapter_before_prose_sentence() {
        let dir = tempfile::tempdir().unwrap();
        let registry = TextWindowSessionRegistry::new();
        let decoders = DecoderRegistry::default();
        let never = AtomicBool::new(false);

        // Positive/negative AFTER_NUMBER cases matching `headings.ts` (including Unicode `\p{Lt}`).
        let path = dir.path().join("after_number.txt");
        let body = concat!(
            "Chapter 1 ǅuro\n",
            "Chapter 2 was still a long way off.\n",
            "\n",
            "Chapter 2: The Storm\n",
            "Regular prose paragraph.\n",
            "\n",
            "Chapter 3 The Storm\n",
            "Chapter 4 was also just prose.\n",
            "chapter 5\n",
            "Chapter Civil War\n",
            "Introduction to the theory of everything was a class she hated\n",
        );
        std::fs::write(&path, body.as_bytes()).unwrap();
        let info = registry
            .open_session(&path, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();
        let summary: Vec<(u64, &str, bool)> = info
            .headings
            .iter()
            .map(|h| (h.row, h.label.as_str(), h.joined))
            .collect();
        assert_eq!(
            summary,
            vec![
                (0, "Chapter 1 ǅuro", false),
                (3, "Chapter 2: The Storm", false),
                (6, "Chapter 3 The Storm", false),
            ]
        );

        // Minimal exact repro: `Chapter 1` immediately followed by `Chapter 2 was still a long way off.`
        let minimal = dir.path().join("after_number_minimal.txt");
        std::fs::write(
            &minimal,
            b"Chapter 1\nChapter 2 was still a long way off.\n",
        )
        .unwrap();
        let minimal_info = registry
            .open_session(&minimal, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();
        assert_eq!(minimal_info.headings.len(), 1);
        assert_eq!(minimal_info.headings[0].row, 0);
        assert_eq!(minimal_info.headings[0].start_byte, 0);
        assert_eq!(minimal_info.headings[0].label, "Chapter 1");
        assert!(!minimal_info.headings[0].joined);
    }

    #[test]
    fn heading_scanner_parses_compound_english_number_words_for_toc_keys() {
        let dir = tempfile::tempdir().unwrap();
        let registry = TextWindowSessionRegistry::new();
        let decoders = DecoderRegistry::default();
        let never = AtomicBool::new(false);

        // 1. Pure TOC with space-separated compound number words followed by dedication -> empty.
        let toc_only = dir.path().join("compound_toc_only.txt");
        let toc_only_body = concat!(
            "Chapter Twenty One\n",
            "Chapter Twenty Two\n",
            "Chapter Twenty Three\n",
            "\n",
            "For my sister, who kept every draft.\n",
        );
        std::fs::write(&toc_only, toc_only_body.as_bytes()).unwrap();
        let toc_only_info = registry
            .open_session(&toc_only, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();
        assert!(toc_only_info.headings.is_empty());

        // 2. Compound TOC (mixed spaces and hyphens) directly followed by numeric `Chapter 21` and prose.
        let toc_into_body = dir.path().join("compound_toc_into_body.txt");
        let prefix = "Chapter Twenty One\nChapter Twenty-Two\nChapter Twenty Three\n\n";
        let body_heading = "Chapter 21\n";
        let expected_start_byte = prefix.len() as u64;
        let full = format!("{prefix}{body_heading}\nThe harbor bell rang twice at dawn.\n");
        std::fs::write(&toc_into_body, full.as_bytes()).unwrap();
        let info = registry
            .open_session(&toc_into_body, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();
        assert_eq!(info.headings.len(), 1);
        assert_eq!(info.headings[0].row, 4);
        assert_eq!(info.headings[0].start_byte, expected_start_byte);
        assert_eq!(info.headings[0].label, "Chapter 21");
        assert!(!info.headings[0].joined);

        // Direct key equivalence across space, hyphen, and digit spellings.
        let k_space = match_heading_line("Chapter Twenty One").unwrap().key;
        let k_hyphen = match_heading_line("Chapter Twenty-One").unwrap().key;
        let k_digit = match_heading_line("Chapter 21").unwrap().key;
        let k_next = match_heading_line("Chapter Twenty Two").unwrap().key;
        assert_eq!(k_space, "chapter 21");
        assert_eq!(k_hyphen, "chapter 21");
        assert_eq!(k_digit, "chapter 21");
        assert_eq!(k_next, "chapter 22");
    }

    #[test]
    fn heading_scanner_handles_long_toc_below_at_and_above_max_headings_with_bounded_memory() {
        let dir = tempfile::tempdir().unwrap();
        let registry = TextWindowSessionRegistry::new();
        let decoders = DecoderRegistry::default();
        let never = AtomicBool::new(false);

        // Cover below MAX_HEADINGS, exactly MAX_HEADINGS, and above MAX_HEADINGS.
        for toc_count in [MAX_HEADINGS - 1, MAX_HEADINGS, MAX_HEADINGS + 5] {
            let mut content = String::new();
            for i in 1..=toc_count {
                content.push_str(&format!("第{i}章\n"));
            }
            let expected_start_byte = content.len() as u64;
            content.push_str("第1章\n");
            content.push_str("正文开始了，这一行足够用来结算前面的目录块。\n");

            let path = dir.path().join(format!("long_toc_{toc_count}.txt"));
            std::fs::write(&path, content.as_bytes()).unwrap();
            let info = registry
                .open_session(&path, None, &decoders, 10, &never)
                .unwrap()
                .unwrap();
            assert_eq!(
                info.headings.len(),
                1,
                "toc_count={toc_count} should emit only the body heading"
            );
            assert_eq!(info.headings[0].row, toc_count as u64);
            assert_eq!(info.headings[0].start_byte, expected_start_byte);
            assert_eq!(info.headings[0].label, "第1章");
            assert!(!info.headings[0].joined);
        }

        // Exact English 10,000-entry TOC (`Part 1` + `Chapter 1..=9999`) followed by body `Chapter 1`.
        let mut english_toc = String::from("Part 1\n");
        for i in 1..MAX_HEADINGS {
            english_toc.push_str(&format!("Chapter {i}\n"));
        }
        let expected_en_byte = english_toc.len() as u64;
        english_toc.push_str("Chapter 1\nThe first chapter begins here.\n");
        let en_path = dir.path().join("long_toc_english_10000.txt");
        std::fs::write(&en_path, english_toc.as_bytes()).unwrap();
        let en_info = registry
            .open_session(&en_path, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();
        assert_eq!(en_info.headings.len(), 1);
        assert_eq!(en_info.headings[0].row, MAX_HEADINGS as u64);
        assert_eq!(en_info.headings[0].start_byte, expected_en_byte);
        assert_eq!(en_info.headings[0].label, "Chapter 1");
        assert!(!en_info.headings[0].joined);

        // Also verify bounded memory when an adversarial TOC exceeds MAX_TOC_KEYS:
        // pending_tail stays <= 2, listed_keys stays <= MAX_TOC_KEYS, and body `Chapter 1` survives.
        let mut scanner = HeadingScanner::default();
        let mut byte_off = 0_u64;
        let oversized = MAX_TOC_KEYS + 32;
        for row in 0..oversized {
            let line = format!("第{}章", row + 1);
            scanner.push(row as u64, byte_off, &line);
            byte_off += line.len() as u64 + 1;
            assert!(scanner.pending_tail.len() <= 2);
            assert!(scanner.listed_keys.len() <= MAX_TOC_KEYS);
        }
        let body_row = oversized as u64;
        let body_byte = byte_off;
        scanner.push(body_row, body_byte, "第1章");
        scanner.push_prose();
        scanner.finish();
        let headings = scanner.into_headings();
        assert_eq!(headings.len(), 1);
        assert_eq!(headings[0].row, body_row);
        assert_eq!(headings[0].start_byte, body_byte);
        assert_eq!(headings[0].label, "第1章");
        assert!(!headings[0].joined);
    }

    #[test]
    fn heading_scanner_preserves_chinese_headings_with_and_without_separators() {
        let dir = tempfile::tempdir().unwrap();
        let registry = TextWindowSessionRegistry::new();
        let decoders = DecoderRegistry::default();
        let never = AtomicBool::new(false);

        let lines = [
            "第一章风起",
            "天色渐暗，城门将闭。",
            "第二章归来",
            "远方的钟声响起。",
            "第三章 归途",
            "江面起雾，孤舟缓缓靠岸。",
            "第四章：灯塔",
            "海风拍打着石阶。",
        ];
        let mut content = String::new();
        let mut line_offsets = Vec::new();
        for line in lines {
            line_offsets.push(content.len() as u64);
            content.push_str(line);
            content.push('\n');
        }

        let path = dir.path().join("chinese_separators.txt");
        std::fs::write(&path, content.as_bytes()).unwrap();
        let info = registry
            .open_session(&path, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();
        let summary: Vec<(u64, u64, &str, bool)> = info
            .headings
            .iter()
            .map(|h| (h.row, h.start_byte, h.label.as_str(), h.joined))
            .collect();
        assert_eq!(
            summary,
            vec![
                (0, line_offsets[0], "第一章风起", false),
                (2, line_offsets[2], "第二章归来", false),
                (4, line_offsets[4], "第三章 归途", false),
                (6, line_offsets[6], "第四章：灯塔", false),
            ]
        );
    }

    #[test]
    fn heading_scanner_handles_adjacent_and_spaced_all_caps_subtitles_without_promoting_prose_caps()
    {
        let dir = tempfile::tempdir().unwrap();
        let registry = TextWindowSessionRegistry::new();
        let decoders = DecoderRegistry::default();
        let never = AtomicBool::new(false);

        let path = dir.path().join("all_caps_subtitles.txt");
        let body = concat!(
            "CHAPTER I\n",
            "THE STORM\n",
            "The rain hammered the shutters all night.\n",
            "\n",
            "CHAPTER II\n",
            "THE HARBOR\n",
            "\n",
            "By morning the wind had shifted.\n",
            "\n",
            "CHAPTER III\n",
            "\n",
            "THE RETURN\n",
            "\n",
            "A lantern flickered on the pier.\n",
            "PROSE ADJACENT BEFORE\n",
            "\n",
            "Another paragraph follows here.\n",
            "\n",
            "PROSE ADJACENT AFTER\n",
            "Immediately followed by prose with no blank line.\n",
            "\n",
            "STANDALONE TITLE\n",
            "\n",
            "Closing paragraph.\n",
        );
        std::fs::write(&path, body.as_bytes()).unwrap();
        let info = registry
            .open_session(&path, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();
        let summary: Vec<(u64, &str, bool)> = info
            .headings
            .iter()
            .map(|h| (h.row, h.label.as_str(), h.joined))
            .collect();
        assert_eq!(
            summary,
            vec![
                (0, "CHAPTER I: THE STORM", false),
                (4, "CHAPTER II: THE HARBOR", false),
                (9, "CHAPTER III: THE RETURN", false),
                (21, "STANDALONE TITLE", false),
            ]
        );
    }

    #[test]
    fn heading_scanner_handles_saturated_toc_keys_for_first_unrecorded_pure_toc_and_exact_capacity()
    {
        let dir = tempfile::tempdir().unwrap();
        let registry = TextWindowSessionRegistry::new();
        let decoders = DecoderRegistry::default();
        let never = AtomicBool::new(false);

        // Build `第1章` .. `第65536章` once (exact MAX_TOC_KEYS capacity).
        let mut base_toc = String::with_capacity(MAX_TOC_KEYS * 16);
        for i in 1..=MAX_TOC_KEYS {
            base_toc.push_str(&format!("第{i}章\n"));
        }

        // 1. Exactly at capacity: repeating the last recorded key (`第65536章`) retains body row 65_536.
        let exact_cap_path = dir.path().join("toc_exact_cap_last_key.txt");
        let exact_cap_body_byte = base_toc.len() as u64;
        let exact_cap_content = format!(
            "{base_toc}第{MAX_TOC_KEYS}章\n正文从最后一章开始，用于验证恰好满容量时的精确匹配。\n"
        );
        std::fs::write(&exact_cap_path, exact_cap_content.as_bytes()).unwrap();
        let exact_info = registry
            .open_session(&exact_cap_path, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();
        assert_eq!(exact_info.headings.len(), 1);
        assert_eq!(exact_info.headings[0].row, MAX_TOC_KEYS as u64);
        assert_eq!(exact_info.headings[0].start_byte, exact_cap_body_byte);
        assert_eq!(exact_info.headings[0].label, format!("第{MAX_TOC_KEYS}章"));
        assert!(!exact_info.headings[0].joined);

        // Append the first unrecorded key (`第65537章`).
        let first_unrecorded = MAX_TOC_KEYS + 1;
        let mut saturated_toc = base_toc;
        saturated_toc.push_str(&format!("第{first_unrecorded}章\n"));

        // 2. Repeating the first unrecorded key (`第65537章`) after saturation retains body row 65_537.
        let repeat_unrecorded_path = dir.path().join("toc_saturated_repeat_unrecorded.txt");
        let repeat_body_byte = saturated_toc.len() as u64;
        let repeat_content = format!(
            "{saturated_toc}第{first_unrecorded}章\n正文从首个超出内存键上限的章节开始。\n"
        );
        std::fs::write(&repeat_unrecorded_path, repeat_content.as_bytes()).unwrap();
        let repeat_info = registry
            .open_session(&repeat_unrecorded_path, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();
        assert_eq!(repeat_info.headings.len(), 1);
        assert_eq!(repeat_info.headings[0].row, first_unrecorded as u64);
        assert_eq!(repeat_info.headings[0].start_byte, repeat_body_byte);
        assert_eq!(
            repeat_info.headings[0].label,
            format!("第{first_unrecorded}章")
        );
        assert!(!repeat_info.headings[0].joined);

        // 3. Pure TOC of the same saturated scale (`第1章`..`第65538章`, triggering overflow rescan) -> empty.
        let mut saturated_pure_toc = saturated_toc;
        saturated_pure_toc.push_str(&format!("第{}章\n", first_unrecorded + 1));
        let pure_toc_path = dir.path().join("toc_saturated_pure.txt");
        let pure_content = format!("{saturated_pure_toc}\n献给所有耐心翻完目录的读者。\n");
        std::fs::write(&pure_toc_path, pure_content.as_bytes()).unwrap();
        let pure_info = registry
            .open_session(&pure_toc_path, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();
        assert!(pure_info.headings.is_empty());
    }

    #[test]
    fn heading_scanner_preserves_chinese_chapter_before_chapter_prefixed_prose_and_filters_pure_toc()
     {
        let dir = tempfile::tempdir().unwrap();
        let registry = TextWindowSessionRegistry::new();
        let decoders = DecoderRegistry::default();
        let never = AtomicBool::new(false);

        // 1a. Different chapter number, single prose line (`第二章讲的是渡海`).
        let trigger_path = dir.path().join("chinese_prose_after_chapter.txt");
        let trigger_body =
            "第一章风起\n第二章讲的是渡海\n随后是普通的正文段落，叙述风暴前的准备。\n";
        std::fs::write(&trigger_path, trigger_body.as_bytes()).unwrap();
        let trigger_info = registry
            .open_session(&trigger_path, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();
        let trigger_summary: Vec<(u64, u64, &str, bool)> = trigger_info
            .headings
            .iter()
            .map(|h| (h.row, h.start_byte, h.label.as_str(), h.joined))
            .collect();
        assert_eq!(trigger_summary, vec![(0, 0, "第一章风起", false)]);

        // 1b. Same chapter number, single prose line (`第一章讲的是渡海`) must NOT jump to row 1.
        let same_num_path = dir.path().join("chinese_same_chapter_prose.txt");
        let same_num_body =
            "第一章风起\n第一章讲的是渡海\n随后是普通的正文段落，叙述风暴前的准备。\n";
        std::fs::write(&same_num_path, same_num_body.as_bytes()).unwrap();
        let same_num_info = registry
            .open_session(&same_num_path, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();
        let same_num_summary: Vec<(u64, u64, &str, bool)> = same_num_info
            .headings
            .iter()
            .map(|h| (h.row, h.start_byte, h.label.as_str(), h.joined))
            .collect();
        assert_eq!(same_num_summary, vec![(0, 0, "第一章风起", false)]);

        // 1c. Two consecutive chapter-prefixed prose lines (`第二章...` + `第三章...`) must keep row 0.
        for (name, body) in [
            (
                "chinese_two_prose_lines_predicate.txt",
                "第一章风起\n第二章讲的是渡海\n第三章讲的是归来\n随后是普通的正文段落。\n",
            ),
            (
                "chinese_two_prose_lines_plain.txt",
                "第一章风起\n第二章开篇便写风暴\n第三章紧接其后展开\n随后是普通的正文段落。\n",
            ),
        ] {
            let path = dir.path().join(name);
            std::fs::write(&path, body.as_bytes()).unwrap();
            let info = registry
                .open_session(&path, None, &decoders, 10, &never)
                .unwrap()
                .unwrap();
            let summary: Vec<(u64, u64, &str, bool)> = info
                .headings
                .iter()
                .map(|h| (h.row, h.start_byte, h.label.as_str(), h.joined))
                .collect();
            assert_eq!(summary, vec![(0, 0, "第一章风起", false)], "case {name}");
        }

        // 2. Both `第一章风起` and `第二章归来` followed by prose stay distinct chapters.
        let normal_path = dir.path().join("chinese_chapters_with_prose.txt");
        let ch1 = "第一章风起\n天色渐暗，城门将闭。\n";
        let ch2_offset = ch1.len() as u64;
        let normal_body = format!("{ch1}第二章归来\n远方的钟声响起。\n");
        std::fs::write(&normal_path, normal_body.as_bytes()).unwrap();
        let normal_info = registry
            .open_session(&normal_path, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();
        let normal_summary: Vec<(u64, u64, &str, bool)> = normal_info
            .headings
            .iter()
            .map(|h| (h.row, h.start_byte, h.label.as_str(), h.joined))
            .collect();
        assert_eq!(
            normal_summary,
            vec![
                (0, 0, "第一章风起", false),
                (2, ch2_offset, "第二章归来", false),
            ]
        );

        // 3. Pure 3+ entry separator-less Chinese TOCs (blank-separated or under `目录`) are filtered.
        for (name, body) in [
            (
                "chinese_no_sep_pure_toc.txt",
                "第一章风起\n第二章归来\n第三章渡海\n\n献给所有在风暴中前行的人。\n",
            ),
            (
                "chinese_no_sep_toc_header.txt",
                "目录\n第一章风起\n第二章归来\n第三章渡海\n献给所有在风暴中前行的人。\n",
            ),
        ] {
            let path = dir.path().join(name);
            std::fs::write(&path, body.as_bytes()).unwrap();
            let info = registry
                .open_session(&path, None, &decoders, 10, &never)
                .unwrap()
                .unwrap();
            assert!(info.headings.is_empty(), "case {name}");
        }

        // 4. A separator-less Chinese TOC directly followed by repeated body `第一章风起` keeps only body row 3.
        let toc_into_body_path = dir.path().join("chinese_no_sep_toc_into_body.txt");
        let prefix = "第一章风起\n第二章归来\n第三章渡海\n";
        let body_offset = prefix.len() as u64;
        let toc_into_body = format!("{prefix}第一章风起\n正文从这里开始。\n");
        std::fs::write(&toc_into_body_path, toc_into_body.as_bytes()).unwrap();
        let toc_into_body_info = registry
            .open_session(&toc_into_body_path, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();
        let toc_body_summary: Vec<(u64, u64, &str, bool)> = toc_into_body_info
            .headings
            .iter()
            .map(|h| (h.row, h.start_byte, h.label.as_str(), h.joined))
            .collect();
        assert_eq!(
            toc_body_summary,
            vec![(3, body_offset, "第一章风起", false)]
        );
    }

    #[test]
    fn heading_scanner_preserves_chapter_then_section_structure_and_filters_chapter_section_toc() {
        let dir = tempfile::tempdir().unwrap();
        let registry = TextWindowSessionRegistry::new();
        let decoders = DecoderRegistry::default();
        let never = AtomicBool::new(false);

        // 1. Chapter immediately followed by Section in the body:
        // each chapter is `joined: false`, and its immediately following section is `joined: true`.
        let lines = [
            "第一章 风起",
            "第一节 起航",
            "江面起风，木船缓缓离岸。",
            "第二章 归来",
            "第一节 靠岸",
            "灯塔的微光穿过夜雾。",
        ];
        let mut body = String::new();
        let mut offsets = Vec::new();
        for line in lines {
            offsets.push(body.len() as u64);
            body.push_str(line);
            body.push('\n');
        }
        let body_path = dir.path().join("chapter_then_section.txt");
        std::fs::write(&body_path, body.as_bytes()).unwrap();
        let body_info = registry
            .open_session(&body_path, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();
        let body_summary: Vec<(u64, u64, &str, u8, bool)> = body_info
            .headings
            .iter()
            .map(|h| (h.row, h.start_byte, h.label.as_str(), h.level, h.joined))
            .collect();
        assert_eq!(
            body_summary,
            vec![
                (0, offsets[0], "第一章 风起", 1, false),
                (1, offsets[1], "第一节 起航", 1, true),
                (3, offsets[3], "第二章 归来", 1, false),
                (4, offsets[4], "第一节 靠岸", 1, true),
            ]
        );

        // 2. Pure front-matter TOC made of consecutive chapters & sections is still filtered out.
        let pure_toc_path = dir.path().join("chapter_section_pure_toc.txt");
        let pure_toc = concat!(
            "第一章 风起\n",
            "第一节 起航\n",
            "第二节 渡海\n",
            "第二章 归来\n",
            "第一节 靠岸\n",
            "\n",
            "献给所有在海上守望的人。\n",
        );
        std::fs::write(&pure_toc_path, pure_toc.as_bytes()).unwrap();
        let pure_toc_info = registry
            .open_session(&pure_toc_path, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();
        assert!(pure_toc_info.headings.is_empty());

        // 3. Chapter+section TOC directly followed by body `第一章 风起` + `第一节 起航` keeps only body entries.
        let toc_prefix = "第一章 风起\n第一节 起航\n第二章 归来\n第一节 靠岸\n\n";
        let ch1_body_off = toc_prefix.len() as u64;
        let ch1_line = "第一章 风起\n";
        let sec1_body_off = ch1_body_off + ch1_line.len() as u64;
        let toc_with_body = format!("{toc_prefix}{ch1_line}第一节 起航\n正文从这里开始。\n");
        let toc_with_body_path = dir.path().join("chapter_section_toc_into_body.txt");
        std::fs::write(&toc_with_body_path, toc_with_body.as_bytes()).unwrap();
        let toc_body_info = registry
            .open_session(&toc_with_body_path, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();
        let toc_body_summary: Vec<(u64, u64, &str, u8, bool)> = toc_body_info
            .headings
            .iter()
            .map(|h| (h.row, h.start_byte, h.label.as_str(), h.level, h.joined))
            .collect();
        assert_eq!(
            toc_body_summary,
            vec![
                (5, ch1_body_off, "第一章 风起", 1, false),
                (6, sec1_body_off, "第一节 起航", 1, true),
            ]
        );

        // 4. Single chapter followed by two consecutive sections before prose, then Chapter 2:
        // both chapters remain navigable at their original rows/bytes, and Chapter 1 keeps both sections.
        let multi_sec_lines = [
            "第一章 风起",
            "第一节 起航",
            "第二节 靠岸",
            "江风渐息，船只系缆停泊。",
            "第二章 归来",
            "岸上的灯火陆续亮起。",
        ];
        let mut multi_sec_body = String::new();
        let mut multi_sec_offsets = Vec::new();
        for line in multi_sec_lines {
            multi_sec_offsets.push(multi_sec_body.len() as u64);
            multi_sec_body.push_str(line);
            multi_sec_body.push('\n');
        }
        let multi_sec_path = dir.path().join("chapter_two_sections_then_ch2.txt");
        std::fs::write(&multi_sec_path, multi_sec_body.as_bytes()).unwrap();
        let multi_sec_info = registry
            .open_session(&multi_sec_path, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();
        let multi_sec_summary: Vec<(u64, u64, &str, u8, bool)> = multi_sec_info
            .headings
            .iter()
            .map(|h| (h.row, h.start_byte, h.label.as_str(), h.level, h.joined))
            .collect();
        assert_eq!(
            multi_sec_summary,
            vec![
                (0, multi_sec_offsets[0], "第一章 风起", 1, false),
                (1, multi_sec_offsets[1], "第一节 起航", 1, true),
                (2, multi_sec_offsets[2], "第二节 靠岸", 1, true),
                (4, multi_sec_offsets[4], "第二章 归来", 1, false),
            ]
        );

        // 5. Single chapter with 10, 11, and 12 consecutive sections before prose:
        // every section stays in exact order with exact row and source byte offset (no 8-section drop).
        for section_count in [10_usize, 11, 12] {
            let mut content = String::new();
            let mut expected: Vec<(u64, u64, String, u8, bool)> = Vec::new();
            let mut row = 0_u64;

            let ch1 = "第一章 风起";
            expected.push((row, content.len() as u64, ch1.to_owned(), 1, false));
            content.push_str(ch1);
            content.push('\n');
            row += 1;

            for sec in 1..=section_count {
                let sec_line = format!("第{sec}节 场景{sec}");
                expected.push((row, content.len() as u64, sec_line.clone(), 1, true));
                content.push_str(&sec_line);
                content.push('\n');
                row += 1;
            }

            content.push_str("正文段落一。\n");
            row += 1;

            let ch2 = "第二章 归来";
            expected.push((row, content.len() as u64, ch2.to_owned(), 1, false));
            content.push_str(ch2);
            content.push('\n');
            content.push_str("正文段落二。\n");

            let path = dir
                .path()
                .join(format!("chapter_{section_count}_sections.txt"));
            std::fs::write(&path, content.as_bytes()).unwrap();
            let info = registry
                .open_session(&path, None, &decoders, 10, &never)
                .unwrap()
                .unwrap();
            let actual: Vec<(u64, u64, String, u8, bool)> = info
                .headings
                .iter()
                .map(|h| (h.row, h.start_byte, h.label.clone(), h.level, h.joined))
                .collect();
            assert_eq!(
                actual, expected,
                "section_count={section_count} must preserve every section in order"
            );
        }

        // 6. Pure TOC with multiple sections per chapter (and pure section-only TOC) are still filtered.
        for (name, content) in [
            (
                "multi_chapter_multi_section_toc.txt",
                "第一章 风起\n第一节 起航\n第二节 渡海\n第二章 归来\n第一节 靠岸\n第二节 归途\n\n献给读者。\n",
            ),
            (
                "section_only_pure_toc.txt",
                "第一节 起航\n第二节 渡海\n第三节 靠岸\n\n献给读者。\n",
            ),
        ] {
            let path = dir.path().join(name);
            std::fs::write(&path, content.as_bytes()).unwrap();
            let info = registry
                .open_session(&path, None, &decoders, 10, &never)
                .unwrap()
                .unwrap();
            assert!(info.headings.is_empty(), "case {name}");
        }
    }

    #[test]
    fn heading_scanner_preserves_prologue_then_part_and_volume_chapter_section_openings() {
        let dir = tempfile::tempdir().unwrap();
        let registry = TextWindowSessionRegistry::new();
        let decoders = DecoderRegistry::default();
        let never = AtomicBool::new(false);

        // 1. `序章` followed directly by `第一卷 风起` then prose: non-repeating rank decrease keeps row 0.
        let prologue_line = "序章\n";
        let vol_offset = prologue_line.len() as u64;
        let prologue_body = format!("{prologue_line}第一卷 风起\n风暴在黎明前抵达港口。\n");
        let prologue_path = dir.path().join("prologue_then_volume.txt");
        std::fs::write(&prologue_path, prologue_body.as_bytes()).unwrap();
        let prologue_info = registry
            .open_session(&prologue_path, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();
        let prologue_summary: Vec<(u64, u64, &str, u8, bool)> = prologue_info
            .headings
            .iter()
            .map(|h| (h.row, h.start_byte, h.label.as_str(), h.level, h.joined))
            .collect();
        assert_eq!(
            prologue_summary,
            vec![
                (0, 0, "序章", 1, false),
                (1, vol_offset, "第一卷 风起", 0, true),
            ]
        );

        // 2. `第一卷` -> `第一章` -> `第一节` -> prose keeps all three nested opening headings.
        let nested_lines = [
            "第一卷 潜龙",
            "第一章 初见",
            "第一节 起航",
            "清晨的雾气笼罩着码头。",
        ];
        let mut nested_body = String::new();
        let mut nested_offsets = Vec::new();
        for line in nested_lines {
            nested_offsets.push(nested_body.len() as u64);
            nested_body.push_str(line);
            nested_body.push('\n');
        }
        let nested_path = dir.path().join("volume_chapter_section.txt");
        std::fs::write(&nested_path, nested_body.as_bytes()).unwrap();
        let nested_info = registry
            .open_session(&nested_path, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();
        let nested_summary: Vec<(u64, u64, &str, u8, bool)> = nested_info
            .headings
            .iter()
            .map(|h| (h.row, h.start_byte, h.label.as_str(), h.level, h.joined))
            .collect();
        assert_eq!(
            nested_summary,
            vec![
                (0, nested_offsets[0], "第一卷 潜龙", 0, false),
                (1, nested_offsets[1], "第一章 初见", 1, true),
                (2, nested_offsets[2], "第一节 起航", 1, true),
            ]
        );

        // 3. Full 4-level opening (`序章` -> `第一卷 风起` -> `第一章 启程` -> `第一节 起航` -> prose)
        // preserves all four entries starting at row 0, byte 0, `joined: false`.
        let four_level_lines = [
            "序章",
            "第一卷 风起",
            "第一章 启程",
            "第一节 起航",
            "海面吹来清晨的第一阵风。",
        ];
        let mut four_level_body = String::new();
        let mut four_level_offsets = Vec::new();
        for line in four_level_lines {
            four_level_offsets.push(four_level_body.len() as u64);
            four_level_body.push_str(line);
            four_level_body.push('\n');
        }
        let four_level_path = dir.path().join("prologue_volume_chapter_section.txt");
        std::fs::write(&four_level_path, four_level_body.as_bytes()).unwrap();
        let four_level_info = registry
            .open_session(&four_level_path, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();
        let four_level_summary: Vec<(u64, u64, &str, u8, bool)> = four_level_info
            .headings
            .iter()
            .map(|h| (h.row, h.start_byte, h.label.as_str(), h.level, h.joined))
            .collect();
        assert_eq!(
            four_level_summary,
            vec![
                (0, 0, "序章", 1, false),
                (1, four_level_offsets[1], "第一卷 风起", 0, true),
                (2, four_level_offsets[2], "第一章 启程", 1, true),
                (3, four_level_offsets[3], "第一节 起航", 1, true),
            ]
        );

        // 4. True repeated-chapter/volume TOCs (including one prefixed by `序章`) are still filtered out.
        for (name, content) in [
            (
                "volume_same_rank_toc.txt",
                "第一卷 潜龙\n第二卷 风起\n第三卷 归来\n\n献给所有同行者。\n",
            ),
            (
                "prologue_plus_repeated_chapters_toc.txt",
                "序章\n第一卷 风起\n第一章 启程\n第一节 起航\n第二章 归来\n\n献给所有同行者。\n",
            ),
        ] {
            let path = dir.path().join(name);
            std::fs::write(&path, content.as_bytes()).unwrap();
            let info = registry
                .open_session(&path, None, &decoders, 10, &never)
                .unwrap()
                .unwrap();
            assert!(info.headings.is_empty(), "case {name}");
        }
    }

    #[test]
    fn heading_scanner_recognizes_toc_headers_regardless_of_case_or_blank_lines() {
        let dir = tempfile::tempdir().unwrap();
        let registry = TextWindowSessionRegistry::new();
        let decoders = DecoderRegistry::default();
        let never = AtomicBool::new(false);

        let toc_entries = "Chapter 1. Loomings\nChapter 2. The Carpet-Bag\nChapter 3. The Spouter-Inn\n\nFor my father, who never read past the first page.\n";
        for (name, header) in [
            ("contents_title_tight.txt", "Contents\n"),
            ("contents_title_blank.txt", "Contents\n\n"),
            ("contents_upper_tight.txt", "CONTENTS\n"),
            ("contents_upper_blank.txt", "CONTENTS\n\n"),
            ("table_of_contents_upper_blank.txt", "TABLE OF CONTENTS\n\n"),
            ("chinese_toc_blank.txt", "目录\n\n"),
        ] {
            let path = dir.path().join(name);
            let content = format!("{header}{toc_entries}");
            std::fs::write(&path, content.as_bytes()).unwrap();
            let info = registry
                .open_session(&path, None, &decoders, 10, &never)
                .unwrap()
                .unwrap();
            assert!(
                info.headings.is_empty(),
                "TOC header case {name} must suppress TOC and not promote header, got {:?}",
                info.headings
            );
        }

        // Distinct-rank 4-heading group under an explicit `目录` header vs without one:
        let four_headings = "序章\n第一卷 风起\n第一章 启程\n第一节 起航\n";

        // 1. With `目录` and a dedication between TOC and body: emit only body rows 8..=11.
        let toc_with_dedication_prefix = format!("目录\n{four_headings}\n献词段落。\n\n");
        let body_start_0 = toc_with_dedication_prefix.len() as u64;
        let body_start_1 = body_start_0 + "序章\n".len() as u64;
        let body_start_2 = body_start_1 + "第一卷 风起\n".len() as u64;
        let body_start_3 = body_start_2 + "第一章 启程\n".len() as u64;
        let case1 = format!("{toc_with_dedication_prefix}{four_headings}正文从此开始。\n");
        let case1_path = dir
            .path()
            .join("explicit_toc_distinct_ranks_with_dedication.txt");
        std::fs::write(&case1_path, case1.as_bytes()).unwrap();
        let case1_info = registry
            .open_session(&case1_path, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();
        let case1_summary: Vec<(u64, u64, &str, u8, bool)> = case1_info
            .headings
            .iter()
            .map(|h| (h.row, h.start_byte, h.label.as_str(), h.level, h.joined))
            .collect();
        assert_eq!(
            case1_summary,
            vec![
                (8, body_start_0, "序章", 1, false),
                (9, body_start_1, "第一卷 风起", 0, true),
                (10, body_start_2, "第一章 启程", 1, true),
                (11, body_start_3, "第一节 起航", 1, true),
            ]
        );

        // 2. With `目录` and body repeating immediately after TOC: emit only the second group (rows 6..=9).
        let toc_direct_prefix = format!("目录\n{four_headings}\n");
        let direct_start_0 = toc_direct_prefix.len() as u64;
        let direct_start_1 = direct_start_0 + "序章\n".len() as u64;
        let direct_start_2 = direct_start_1 + "第一卷 风起\n".len() as u64;
        let direct_start_3 = direct_start_2 + "第一章 启程\n".len() as u64;
        let case2 = format!("{toc_direct_prefix}{four_headings}正文从此开始。\n");
        let case2_path = dir
            .path()
            .join("explicit_toc_distinct_ranks_direct_body.txt");
        std::fs::write(&case2_path, case2.as_bytes()).unwrap();
        let case2_info = registry
            .open_session(&case2_path, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();
        let case2_summary: Vec<(u64, u64, &str, u8, bool)> = case2_info
            .headings
            .iter()
            .map(|h| (h.row, h.start_byte, h.label.as_str(), h.level, h.joined))
            .collect();
        assert_eq!(
            case2_summary,
            vec![
                (6, direct_start_0, "序章", 1, false),
                (7, direct_start_1, "第一卷 风起", 0, true),
                (8, direct_start_2, "第一章 启程", 1, true),
                (9, direct_start_3, "第一节 起航", 1, true),
            ]
        );

        // 3. Without `目录`: emit the full 4-level opening starting at row 0, byte 0, `joined: false`.
        let plain_start_1 = "序章\n".len() as u64;
        let plain_start_2 = plain_start_1 + "第一卷 风起\n".len() as u64;
        let plain_start_3 = plain_start_2 + "第一章 启程\n".len() as u64;
        let case3 = format!("{four_headings}正文从此开始。\n");
        let case3_path = dir.path().join("no_toc_header_distinct_ranks.txt");
        std::fs::write(&case3_path, case3.as_bytes()).unwrap();
        let case3_info = registry
            .open_session(&case3_path, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();
        let case3_summary: Vec<(u64, u64, &str, u8, bool)> = case3_info
            .headings
            .iter()
            .map(|h| (h.row, h.start_byte, h.label.as_str(), h.level, h.joined))
            .collect();
        assert_eq!(
            case3_summary,
            vec![
                (0, 0, "序章", 1, false),
                (1, plain_start_1, "第一卷 风起", 0, true),
                (2, plain_start_2, "第一章 启程", 1, true),
                (3, plain_start_3, "第一节 起航", 1, true),
            ]
        );
    }

    #[test]
    fn heading_scanner_uses_parsed_numeral_boundary_for_subtitle_absorption() {
        let dir = tempfile::tempdir().unwrap();
        let registry = TextWindowSessionRegistry::new();
        let decoders = DecoderRegistry::default();
        let never = AtomicBool::new(false);

        let path = dir.path().join("subtitle_boundaries.txt");
        let body = concat!(
            // Abbreviation with dot (`CHAP.`): dot is NOT an inline title separator.
            "CHAP. I\n",
            "THE STORM\n",
            "Rain beat against the lighthouse glass.\n",
            "\n",
            "CHAP. IV.\n",
            "\n",
            "THE HARBOR\n",
            "\n",
            "Morning fog rolled across the quay.\n",
            "\n",
            // Hyphenated compound numeral (`TWENTY-ONE`): hyphen is NOT an inline title separator.
            "CHAPTER TWENTY-ONE\n",
            "THE CROSSING\n",
            "They weighed anchor before sunrise.\n",
            "\n",
            "CHAPTER TWENTY-TWO\n",
            "\n",
            "THE RETURN\n",
            "\n",
            "The bell tower appeared through the mist.\n",
            "\n",
            // Headings that ALREADY carry an inline title absorb the all-caps line without overwriting.
            "Chapter 1. Loomings\n",
            "CALL ME ISHMAEL\n",
            "Some years ago—never mind how long precisely.\n",
            "\n",
            "Chapter Twenty-One: Loomings\n",
            "\n",
            "THE SECOND WATCH\n",
            "\n",
            "The deck was slick with salt spray.\n",
            "\n",
            "Chapter 3 The Storm\n",
            "AFTER THE GALE\n",
            "By noon the sky cleared.\n",
        );
        std::fs::write(&path, body.as_bytes()).unwrap();
        let info = registry
            .open_session(&path, None, &decoders, 10, &never)
            .unwrap()
            .unwrap();
        let summary: Vec<(&str, bool)> = info
            .headings
            .iter()
            .map(|h| (h.label.as_str(), h.joined))
            .collect();
        assert_eq!(
            summary,
            vec![
                ("CHAP. I: THE STORM", false),
                ("CHAP. IV.: THE HARBOR", false),
                ("CHAPTER TWENTY-ONE: THE CROSSING", false),
                ("CHAPTER TWENTY-TWO: THE RETURN", false),
                ("Chapter 1. Loomings", false),
                ("Chapter Twenty-One: Loomings", false),
                ("Chapter 3 The Storm", false),
            ]
        );
    }

    #[test]
    fn open_session_returns_stream_cancelled_and_registers_nothing_when_cancelled_during_toc_overflow_rescan()
     {
        use std::sync::atomic::AtomicUsize;

        use crate::fs_reader::{
            StreamDecoder, TextDecoderService, UTF8_LABEL, Utf8LossyDecoderService,
            Utf8OnlyDetector,
        };

        struct CancelOnSecondStreamDecoder {
            cancel_flag: Arc<AtomicBool>,
            stream_calls: AtomicUsize,
        }

        impl TextDecoderService for CancelOnSecondStreamDecoder {
            fn label(&self) -> &'static str {
                UTF8_LABEL
            }

            fn accepts(&self, label: &str) -> bool {
                Utf8LossyDecoderService.accepts(label)
            }

            fn new_stream(&self) -> Box<dyn StreamDecoder> {
                if self.stream_calls.fetch_add(1, Ordering::AcqRel) == 1 {
                    self.cancel_flag.store(true, Ordering::Release);
                }
                Utf8LossyDecoderService.new_stream()
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let mut crlf_toc = String::with_capacity((MAX_TOC_KEYS + 2) * 18);
        for i in 1..=(MAX_TOC_KEYS + 1) {
            crlf_toc.push_str(&format!("第{i}章\r\n"));
        }
        let repeated = format!("第{}章", MAX_TOC_KEYS + 1);

        // 1. Mid-file overflow rescan cancellation (body heading followed by prose).
        let mid_path = dir.path().join("toc_overflow_cancel_mid.txt");
        let mid_content = format!("{crlf_toc}{repeated}\r\n正文段落触发目录结算。\r\n");
        std::fs::write(&mid_path, mid_content.as_bytes()).unwrap();

        let mid_cancel = Arc::new(AtomicBool::new(false));
        let mid_decoders = DecoderRegistry::new(
            vec![Box::new(CancelOnSecondStreamDecoder {
                cancel_flag: Arc::clone(&mid_cancel),
                stream_calls: AtomicUsize::new(0),
            })],
            Box::new(Utf8OnlyDetector),
        );
        let mid_registry = TextWindowSessionRegistry::new();
        let mid_result = mid_registry.open_session(&mid_path, None, &mid_decoders, 10, &mid_cancel);
        assert!(
            matches!(mid_result, Err(CoreError::StreamCancelled)),
            "mid-file overflow rescan cancellation must return StreamCancelled, got {mid_result:?}"
        );
        assert_eq!(mid_registry.active_count(), 0);

        // 2. EOF overflow rescan cancellation (repeated body heading is the final line at EOF).
        let eof_path = dir.path().join("toc_overflow_cancel_eof.txt");
        let eof_content = format!("{crlf_toc}{repeated}");
        std::fs::write(&eof_path, eof_content.as_bytes()).unwrap();

        let eof_cancel = Arc::new(AtomicBool::new(false));
        let eof_decoders = DecoderRegistry::new(
            vec![Box::new(CancelOnSecondStreamDecoder {
                cancel_flag: Arc::clone(&eof_cancel),
                stream_calls: AtomicUsize::new(0),
            })],
            Box::new(Utf8OnlyDetector),
        );
        let eof_registry = TextWindowSessionRegistry::new();
        let eof_result = eof_registry.open_session(&eof_path, None, &eof_decoders, 10, &eof_cancel);
        assert!(
            matches!(eof_result, Err(CoreError::StreamCancelled)),
            "EOF overflow rescan cancellation must return StreamCancelled, got {eof_result:?}"
        );
        assert_eq!(eof_registry.active_count(), 0);
    }

    #[test]
    fn open_session_verified_populates_source_verification_cache_for_ok_and_changed_218() {
        use std::sync::atomic::AtomicUsize;
        use std::time::Duration;

        use crate::db::{
            Database, SourceVerificationCache, verify_document_file_cached_with_hasher,
        };
        use crate::domain::DocumentSourceState;
        use crate::fs_reader::{SUPPORTS_SESSION_VERIFICATION_CACHE, hash_file};

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("windowed.txt");
        let original = "Line 01 of windowed corpus\nLine 02 of windowed corpus\n";
        std::fs::write(&path, original).unwrap();
        std::fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(SystemTime::now() - Duration::from_secs(10))
            .unwrap();

        let db = Database::open_in_memory().unwrap();
        let doc = db.register_document(&path).unwrap();
        let registry = TextWindowSessionRegistry::new();
        let decoders = DecoderRegistry::default();
        let cache = SourceVerificationCache::new();
        let never = AtomicBool::new(false);

        // 1. Windowed open succeeds and populates `cache` from its single indexing pass.
        let info = registry
            .open_session_verified(
                &path,
                None,
                TextWindowOpenVerification {
                    document_id: &doc.id,
                    expected_file_hash: &doc.file_hash,
                    cache: &cache,
                },
                &decoders,
                10,
                &never,
            )
            .unwrap()
            .expect("file exceeding threshold should open windowed session");
        assert!(registry.close_session(&info.session_id));

        let hash_calls = AtomicUsize::new(0);
        let verified_ok = verify_document_file_cached_with_hasher(&doc, &cache, |p| {
            hash_calls.fetch_add(1, Ordering::SeqCst);
            hash_file(p)
        })
        .unwrap();
        assert_eq!(verified_ok.state, DocumentSourceState::Ok);
        let expected_ok_calls = if SUPPORTS_SESSION_VERIFICATION_CACHE {
            0
        } else {
            1
        };
        assert_eq!(
            hash_calls.load(Ordering::SeqCst),
            expected_ok_calls,
            "independent verify after windowed open should skip re-reading only when session cache is supported"
        );

        // 2. Same-length edit + windowed open fails with SourceChanged AND caches the actual
        //    hash so the follow-up source verification doesn't scan the file a second time on Unix.
        let edited = "Line 01 of modified corpus\nLine 02 of windowed corpus\n";
        assert_eq!(edited.len(), original.len());
        std::fs::write(&path, edited).unwrap();
        std::fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(SystemTime::now() - Duration::from_secs(5))
            .unwrap();

        let err = registry
            .open_session_verified(
                &path,
                None,
                TextWindowOpenVerification {
                    document_id: &doc.id,
                    expected_file_hash: &doc.file_hash,
                    cache: &cache,
                },
                &decoders,
                10,
                &never,
            )
            .unwrap_err();
        assert!(matches!(err, CoreError::SourceChanged(_)));

        let verified_changed = verify_document_file_cached_with_hasher(&doc, &cache, |p| {
            hash_calls.fetch_add(1, Ordering::SeqCst);
            hash_file(p)
        })
        .unwrap();
        assert_eq!(verified_changed.state, DocumentSourceState::Changed);
        let expected_changed_calls = if SUPPORTS_SESSION_VERIFICATION_CACHE {
            0
        } else {
            2
        };
        assert_eq!(
            hash_calls.load(Ordering::SeqCst),
            expected_changed_calls,
            "follow-up verify after windowed SourceChanged should reuse indexed hash when session cache is supported"
        );
    }

    #[test]
    fn open_session_verified_coalesces_concurrent_verify_and_releases_on_cancel_218() {
        use std::sync::atomic::AtomicUsize;
        use std::sync::mpsc;
        use std::time::Duration;

        use crate::db::{
            Database, SourceVerificationCache, verify_document_file_cached_with_hasher,
        };
        use crate::domain::DocumentSourceState;
        use crate::fs_reader::{
            DecoderRegistry, StreamDecoder, TextDecoderService, UTF8_LABEL,
            Utf8LossyDecoderService, Utf8OnlyDetector, hash_file,
        };

        struct BlockingDecoder {
            entered: Mutex<Option<mpsc::Sender<()>>>,
            release: Mutex<Option<mpsc::Receiver<()>>>,
        }

        impl TextDecoderService for BlockingDecoder {
            fn label(&self) -> &'static str {
                UTF8_LABEL
            }

            fn accepts(&self, label: &str) -> bool {
                Utf8LossyDecoderService.accepts(label)
            }

            fn new_stream(&self) -> Box<dyn StreamDecoder> {
                if let Some(tx) = self.entered.lock().unwrap().take() {
                    let _ = tx.send(());
                }
                if let Some(rx) = self.release.lock().unwrap().take() {
                    let _ = rx.recv_timeout(Duration::from_secs(5));
                }
                Utf8LossyDecoderService.new_stream()
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("windowed-concurrent.txt");
        std::fs::write(&path, "Line 1 of large file\nLine 2 of large file\n").unwrap();

        let db = Database::open_in_memory().unwrap();
        let doc = db.register_document(&path).unwrap();
        let timeout = Duration::from_secs(5);

        // 1. Concurrent `verify_document_file_cached_with_hasher` waits for in-flight
        //    `open_session_verified` and receives Ok with ZERO extra file reads.
        let cache = SourceVerificationCache::new();
        let registry = TextWindowSessionRegistry::new();
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let decoders = DecoderRegistry::new(
            vec![Box::new(BlockingDecoder {
                entered: Mutex::new(Some(entered_tx)),
                release: Mutex::new(Some(release_rx)),
            })],
            Box::new(Utf8OnlyDetector),
        );

        let reg1 = registry.clone();
        let path1 = path.clone();
        let doc1 = doc.clone();
        let cache1 = cache.clone();
        let index_thread = std::thread::spawn(move || {
            let never = AtomicBool::new(false);
            reg1.open_session_verified(
                &path1,
                None,
                TextWindowOpenVerification {
                    document_id: &doc1.id,
                    expected_file_hash: &doc1.file_hash,
                    cache: &cache1,
                },
                &decoders,
                10,
                &never,
            )
        });

        entered_rx.recv_timeout(timeout).unwrap();

        let verify_calls = Arc::new(AtomicUsize::new(0));
        let doc2 = doc.clone();
        let cache2 = cache.clone();
        let verify_calls2 = Arc::clone(&verify_calls);
        let verify_thread = std::thread::spawn(move || {
            verify_document_file_cached_with_hasher(&doc2, &cache2, |p| {
                verify_calls2.fetch_add(1, Ordering::SeqCst);
                hash_file(p)
            })
        });

        std::thread::sleep(Duration::from_millis(25));
        release_tx.send(()).unwrap();

        let session = index_thread.join().unwrap().unwrap().unwrap();
        assert!(registry.close_session(&session.session_id));
        let status = verify_thread.join().unwrap().unwrap();
        assert_eq!(status.state, DocumentSourceState::Ok);
        assert_eq!(
            verify_calls.load(Ordering::SeqCst),
            0,
            "verify overlapping with in-flight windowed TXT indexing must not read the file again"
        );

        // 2. If the in-flight windowed TXT indexing is cancelled, waiting verify wakes up
        //    and runs its own full hash cleanly.
        let cancel_cache = SourceVerificationCache::new();
        let cancel_registry = TextWindowSessionRegistry::new();
        let (c_entered_tx, c_entered_rx) = mpsc::channel();
        let (c_release_tx, c_release_rx) = mpsc::channel();
        let cancel_decoders = DecoderRegistry::new(
            vec![Box::new(BlockingDecoder {
                entered: Mutex::new(Some(c_entered_tx)),
                release: Mutex::new(Some(c_release_rx)),
            })],
            Box::new(Utf8OnlyDetector),
        );
        let cancelled = Arc::new(AtomicBool::new(false));
        let cancelled_worker = Arc::clone(&cancelled);
        let reg_c = cancel_registry.clone();
        let path_c = path.clone();
        let doc_c = doc.clone();
        let cache_c = cancel_cache.clone();
        let cancelled_index = std::thread::spawn(move || {
            reg_c.open_session_verified(
                &path_c,
                None,
                TextWindowOpenVerification {
                    document_id: &doc_c.id,
                    expected_file_hash: &doc_c.file_hash,
                    cache: &cache_c,
                },
                &cancel_decoders,
                10,
                &cancelled_worker,
            )
        });

        c_entered_rx.recv_timeout(timeout).unwrap();

        let fallback_calls = Arc::new(AtomicUsize::new(0));
        let doc_f = doc.clone();
        let cache_f = cancel_cache.clone();
        let fallback_calls_w = Arc::clone(&fallback_calls);
        let waiting_verify = std::thread::spawn(move || {
            verify_document_file_cached_with_hasher(&doc_f, &cache_f, |p| {
                fallback_calls_w.fetch_add(1, Ordering::SeqCst);
                hash_file(p)
            })
        });

        std::thread::sleep(Duration::from_millis(25));
        cancelled.store(true, Ordering::Release);
        c_release_tx.send(()).unwrap();

        assert!(matches!(
            cancelled_index.join().unwrap(),
            Err(CoreError::StreamCancelled)
        ));
        let fallback_status = waiting_verify.join().unwrap().unwrap();
        assert_eq!(fallback_status.state, DocumentSourceState::Ok);
        assert_eq!(fallback_calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn open_session_verified_takes_over_earlier_verify_and_avoids_second_full_read_218() {
        use std::sync::atomic::AtomicUsize;
        use std::sync::mpsc;
        use std::time::Duration;

        use crate::db::{
            Database, SourceVerificationCache, verify_document_file_cached_with_cancel_hasher,
        };
        use crate::domain::DocumentSourceState;
        use crate::fs_reader::{DecoderRegistry, hash_open_file_with_cancel};

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("reverse-order.txt");
        std::fs::write(
            &path,
            "Line 1 of reverse-order file\nLine 2 of reverse-order file\n",
        )
        .unwrap();

        let db = Database::open_in_memory().unwrap();
        let doc = db.register_document(&path).unwrap();
        let timeout = Duration::from_secs(5);

        let cache = SourceVerificationCache::new();
        let registry = TextWindowSessionRegistry::new();
        let decoders = DecoderRegistry::default();
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let completed_verify_reads = Arc::new(AtomicUsize::new(0));

        // 1. Ordinary verification starts FIRST and pauses before scanning the file.
        let doc1 = doc.clone();
        let cache1 = cache.clone();
        let completed1 = Arc::clone(&completed_verify_reads);
        let verify_thread = std::thread::spawn(move || {
            verify_document_file_cached_with_cancel_hasher(
                &doc1,
                &cache1,
                |file, _path, superseded| {
                    entered_tx.send(()).unwrap();
                    release_rx.recv_timeout(timeout).unwrap();
                    let digest = hash_open_file_with_cancel(file, superseded)?;
                    completed1.fetch_add(1, Ordering::SeqCst);
                    Ok(digest)
                },
            )
        });

        entered_rx.recv_timeout(timeout).unwrap();

        // 2. Windowed TXT indexing starts while the earlier verify is active:
        //    it takes over leadership, supersedes the earlier verify read, and
        //    completes in one full-file scan.
        let never = AtomicBool::new(false);
        let reg2 = registry.clone();
        let path2 = path.clone();
        let doc2 = doc.clone();
        let cache2 = cache.clone();
        let index_thread = std::thread::spawn(move || {
            reg2.open_session_verified(
                &path2,
                None,
                TextWindowOpenVerification {
                    document_id: &doc2.id,
                    expected_file_hash: &doc2.file_hash,
                    cache: &cache2,
                },
                &decoders,
                10,
                &never,
            )
        });

        // Release verify after index takeover has started; verify aborts its redundant
        // scan immediately and receives Ok from the indexing pass.
        std::thread::sleep(Duration::from_millis(25));
        release_tx.send(()).unwrap();

        let session = index_thread.join().unwrap().unwrap().unwrap();
        assert!(registry.close_session(&session.session_id));
        let status = verify_thread.join().unwrap().unwrap();
        assert_eq!(status.state, DocumentSourceState::Ok);
        assert_eq!(
            completed_verify_reads.load(Ordering::SeqCst),
            0,
            "earlier ordinary verify must abort when windowed TXT indexing takes over"
        );
    }
}
