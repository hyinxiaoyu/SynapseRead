//! Full loopback end-to-end test suite for the LAN book sync import
//! orchestrator (`L-loop`, ADR 0008, `#148`).
//!
//! Compiled under `#[cfg(test)]` so `cargo test --workspace` executes every
//! scenario automatically on Linux, macOS, and Windows CI without needing
//! `--features test-loopback`.

use std::future::Future;
use std::io::{self, Write};
use std::net::{Ipv4Addr, SocketAddrV4};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use bytes::Bytes;
use http_body_util::{BodyExt as _, Full};
use hyper::{Response, StatusCode, header};
use sha2::{Digest as _, Sha256};
use synapse_core::db::Database;
use synapse_core::domain::{
    AnchorLocation, CreateBookmarkInput, CreateExcerptInput, Document, DocumentFormat,
    ImportDocumentResult, ImportLimits, NormalizedRect,
};
use synapse_core::library::{ManagedLibrary, StageWriter, StagedFile};

use crate::address::{AddressPolicy, InterfaceProvider, PeerPolicy, RawInterface};
use crate::bind::bind_auto_for_tests;
use crate::client::{CancelHandle, CancelToken, LanClient, LanClientConfig, PairedClient};
use crate::error::{LanError, LanResult};
use crate::http::{
    HttpServerConfig, LanHttpHandler, LanResponse, SourceApiHandler, finalize_response,
    json_response,
};
use crate::listener::{LanListener, LanListenerHandle, ListenerConfig, TokioMonotonicClock};
use crate::orchestrator::{
    BookCommitEvent, BookImportDecision, BookSyncState, BookmarkPlanSkipReason, ComponentOutcome,
    DefaultStageFactory, ExecuteTestHooks, ImportProgress, MAX_PLANNER_CONCURRENCY,
    OrchestratorConfig, PlannedBookmarkStatus, StageFactory, classify_catalog, execute_import,
    execute_import_with_stage_factory, execute_import_with_test_hooks, plan_import,
};
use crate::session::{
    AuthorizedContext, SessionConfig, SessionManager, SharePermissions, SnapshotBook,
};
use crate::source::SqliteSourceApiHandler;

// ---------------------------------------------------------------------------
// Test harness helpers
// ---------------------------------------------------------------------------

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(label: &str) -> Self {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let seq = SEQ.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let path = std::env::temp_dir().join(format!(
            "synapse-lan-e2e-{label}-{}-{nanos}-{seq}",
            std::process::id()
        ));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

struct LoopbackInterfaceProvider;

impl InterfaceProvider for LoopbackInterfaceProvider {
    fn list_interfaces(&self) -> LanResult<Vec<RawInterface>> {
        Ok(vec![RawInterface {
            name: "lo0".into(),
            ip: Ipv4Addr::LOCALHOST,
            netmask: Ipv4Addr::new(255, 0, 0, 0),
            prefix_len: 8,
            is_up: true,
            is_loopback: true,
            is_broadcast: false,
            is_point_to_point: false,
        }])
    }
}

fn fixture_doc(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../fixtures/documents")
        .join(name)
}

fn copy_fixture_to(dir: &Path, fixture_name: &str, dest_name: &str) -> PathBuf {
    let dest = dir.join(dest_name);
    std::fs::copy(fixture_doc(fixture_name), &dest).expect("copy fixture document");
    dest
}

fn write_bytes(dir: &Path, name: &str, bytes: &[u8]) -> PathBuf {
    let dest = dir.join(name);
    std::fs::write(&dest, bytes).expect("write test bytes");
    dest
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(out, "{b:02x}");
    }
    out
}

fn txt_anchor(start: u64, end: u64, line: u64) -> AnchorLocation {
    AnchorLocation::Txt {
        start_byte_offset: start,
        end_byte_offset: end,
        line_index: line,
    }
}

fn pdf_anchor(page_index: u32) -> AnchorLocation {
    AnchorLocation::Pdf {
        page_index,
        rects: vec![NormalizedRect {
            x: 0.1,
            y: 0.2,
            width: 0.3,
            height: 0.1,
        }],
        page_spans: None,
    }
}

fn epub_anchor(chapter: &str, cfi: &str) -> AnchorLocation {
    AnchorLocation::Epub {
        cfi_range: cfi.to_owned(),
        chapter_href: chapter.to_owned(),
    }
}

fn count_staging_entries(library: &ManagedLibrary) -> usize {
    let dir = library.staging_dir();
    if !dir.exists() {
        return 0;
    }
    std::fs::read_dir(&dir)
        .expect("read staging dir")
        .filter_map(Result::ok)
        .count()
}

struct PeerNode {
    _dir: TempDir,
    files_dir: PathBuf,
    db: Arc<Mutex<Database>>,
    library: ManagedLibrary,
}

impl PeerNode {
    fn new(label: &str) -> Self {
        let dir = TempDir::new(label);
        let files_dir = dir.path().join("external-files");
        std::fs::create_dir_all(&files_dir).expect("create external files dir");
        let db = Database::open(&dir.path().join("synapse.sqlite")).expect("open sqlite db");
        let library = ManagedLibrary::new(dir.path());
        Self {
            _dir: dir,
            files_dir,
            db: Arc::new(Mutex::new(db)),
            library,
        }
    }

    fn register(&self, path: &Path) -> Document {
        self.db
            .lock()
            .expect("lock db")
            .register_document(path)
            .expect("register document")
    }
}

struct RunningSource {
    addr: SocketAddrV4,
    code: String,
    session: Arc<SessionManager>,
    file_bytes_sent: Arc<AtomicU64>,
    _listener: LanListenerHandle,
}

impl RunningSource {
    fn start(
        source_db: Arc<Mutex<Database>>,
        permissions: SharePermissions,
        snapshot_books: Vec<SnapshotBook>,
        chunk_size: Option<usize>,
    ) -> Self {
        let file_bytes_sent = Arc::new(AtomicU64::new(0));
        let mut api = SqliteSourceApiHandler::with_file_bytes_counter(
            source_db,
            Arc::clone(&file_bytes_sent),
        );
        if let Some(cs) = chunk_size {
            api = api.with_chunk_size(cs);
        }
        Self::start_with_api(Arc::new(api), file_bytes_sent, permissions, snapshot_books)
    }

    fn start_with_api<A: SourceApiHandler>(
        api: Arc<A>,
        file_bytes_sent: Arc<AtomicU64>,
        permissions: SharePermissions,
        snapshot_books: Vec<SnapshotBook>,
    ) -> Self {
        let bound = bind_auto_for_tests(
            Ipv4Addr::LOCALHOST,
            0..=0,
            AddressPolicy::loopback_for_tests(),
        )
        .expect("bind loopback listener");
        let addr = bound.local_addr;

        let clock = Arc::new(TokioMonotonicClock);
        let (session, code) = SessionManager::new(
            SessionConfig::default(),
            clock.clone(),
            permissions,
            snapshot_books,
        )
        .expect("create session");
        let session = Arc::new(session);

        let handler = Arc::new(LanHttpHandler::new(
            addr,
            Arc::clone(&session),
            api,
            HttpServerConfig::default(),
        ));

        let peer_policy = PeerPolicy::loopback_for_tests();
        let listener_cfg = ListenerConfig {
            enforce_candidate_interface: false,
            ..ListenerConfig::default()
        };
        let listener = LanListener::start(
            bound,
            peer_policy,
            Arc::new(LoopbackInterfaceProvider),
            clock,
            listener_cfg,
            handler,
        );
        session.attach_listener(listener.control());

        Self {
            addr,
            code: code.expose().to_owned(),
            session,
            file_bytes_sent,
            _listener: listener,
        }
    }

    fn file_bytes_sent(&self) -> u64 {
        self.file_bytes_sent.load(Ordering::Acquire)
    }

    async fn pair_receiver(&self) -> PairedClient {
        let client =
            LanClient::new_loopback_for_tests(&self.addr.to_string(), LanClientConfig::default())
                .expect("loopback client");
        let cancel = CancelToken::never();
        let hello = client.hello(&cancel).await.expect("hello");
        assert_eq!(hello.protocol, 1);
        client.pair(&self.code, &cancel).await.expect("pair")
    }
}

fn snapshot_all(node: &PeerNode) -> Vec<SnapshotBook> {
    node.db
        .lock()
        .expect("lock db")
        .list_documents()
        .expect("list docs")
        .into_iter()
        .map(|d| SnapshotBook {
            document_id: d.id,
            snapshot_file_hash: d.file_hash,
        })
        .collect()
}

// ---------------------------------------------------------------------------
// 1. New books across all formats (PDF, EPUB, TXT, .md) + privacy checks
// ---------------------------------------------------------------------------

#[tokio::test]
async fn e2e_new_books_all_formats_and_ui_plan_hides_anchor_internals() {
    let source = PeerNode::new("src-all-formats");
    let receiver = PeerNode::new("dst-all-formats");

    let pdf_path = copy_fixture_to(&source.files_dir, "sample.pdf", "paper.pdf");
    let epub_path = copy_fixture_to(&source.files_dir, "sample.epub", "novel.epub");
    let txt_path = copy_fixture_to(&source.files_dir, "sample.txt", "notes.txt");
    let mut md_bytes = std::fs::read(fixture_doc("sample.txt")).expect("read sample.txt");
    md_bytes.extend_from_slice(b"\n# Markdown Addendum\n");
    let md_path = write_bytes(&source.files_dir, "readme.md", &md_bytes);

    let pdf_doc = source.register(&pdf_path);
    let epub_doc = source.register(&epub_path);
    let txt_doc = source.register(&txt_path);
    let md_doc = source.register(&md_path);

    {
        let mut db = source.db.lock().expect("lock source db");
        db.update_document_cursor(&pdf_doc.id, &pdf_anchor(0), Some(0.25))
            .expect("pdf cursor");
        db.create_bookmark(&CreateBookmarkInput {
            document_id: pdf_doc.id.clone(),
            anchor: pdf_anchor(1),
            label: Some("PDF BM".into()),
            expected_file_hash: None,
        })
        .expect("pdf bm");

        db.update_document_cursor(
            &epub_doc.id,
            &epub_anchor("ch1.xhtml", "epubcfi(/6/2!/4/2/1:0)"),
            Some(0.5),
        )
        .expect("epub cursor");
        db.create_bookmark(&CreateBookmarkInput {
            document_id: epub_doc.id.clone(),
            anchor: epub_anchor("ch2.xhtml", "epubcfi(/6/4!/4/2/1:0)"),
            label: Some("EPUB BM".into()),
            expected_file_hash: None,
        })
        .expect("epub bm");

        db.update_document_cursor(&txt_doc.id, &txt_anchor(0, 12, 0), Some(0.1))
            .expect("txt cursor");
        db.create_bookmark(&CreateBookmarkInput {
            document_id: txt_doc.id.clone(),
            anchor: txt_anchor(13, 25, 1),
            label: Some("TXT BM".into()),
            expected_file_hash: None,
        })
        .expect("txt bm");

        db.update_document_cursor(&md_doc.id, &txt_anchor(0, 10, 0), Some(0.75))
            .expect("md cursor");
        db.create_bookmark(&CreateBookmarkInput {
            document_id: md_doc.id.clone(),
            anchor: txt_anchor(20, 35, 2),
            label: Some("MD BM".into()),
            expected_file_hash: None,
        })
        .expect("md bm");
    }

    let running = RunningSource::start(
        Arc::clone(&source.db),
        SharePermissions {
            positions: true,
            bookmarks: true,
        },
        snapshot_all(&source),
        None,
    );
    let paired = running.pair_receiver().await;
    let cancel = CancelToken::never();
    let catalog = paired.catalog(&cancel).await.expect("catalog");
    assert_eq!(catalog.books.len(), 4);

    // Cheap stat-only classification
    let classified = classify_catalog(&receiver.db, &catalog.books, &ImportLimits::default())
        .await
        .expect("classify");
    assert!(classified.iter().all(|c| c.state == BookSyncState::New));

    // Plan import
    let mut plan_progress_events = Vec::new();
    let mut plan = plan_import(
        &paired,
        &receiver.db,
        &catalog.books,
        &OrchestratorConfig::default(),
        &cancel,
        |p| plan_progress_events.push(p),
    )
    .await
    .expect("plan_import");
    assert_eq!(plan_progress_events.len(), 4);

    // F-20 & R3-07: ImportPlanSummary JSON must never contain anchor internals or file paths.
    let summary_json = serde_json::to_string(&plan.summary()).expect("serialize summary");
    for forbidden in [
        "cfiRange",
        "chapterHref",
        "startByteOffset",
        "pageIndex",
        "expectedCursor",
        "filePath",
    ] {
        assert!(
            !summary_json.contains(forbidden),
            "ImportPlanSummary leaked forbidden field '{forbidden}': {summary_json}"
        );
    }

    let decisions = plan.default_decisions();
    assert_eq!(decisions.len(), 4);

    let mut committed = Vec::new();
    let report = execute_import(
        &paired,
        &receiver.db,
        &receiver.library,
        &mut plan,
        &decisions,
        &OrchestratorConfig::default(),
        &cancel,
        |evt| committed.push(evt),
        |_| {},
    )
    .await;

    assert!(!report.cancelled);
    assert!(report.session_error.is_none());
    assert_eq!(report.books.len(), 4);
    assert_eq!(committed.len(), 4);
    assert!(running.file_bytes_sent() > 0);
    assert_eq!(count_staging_entries(&receiver.library), 0);

    for res in &report.books {
        assert_eq!(res.file, ComponentOutcome::Applied);
        assert_eq!(res.position, ComponentOutcome::Applied);
        assert_eq!(res.bookmarks, ComponentOutcome::Applied);
        assert_eq!(res.bookmark_counts.inserted, 1);
    }

    // Verify all 4 files landed in managed library with preserved extensions (including .md!).
    let rx_docs = receiver
        .db
        .lock()
        .expect("lock rx db")
        .list_documents()
        .expect("list rx docs");
    assert_eq!(rx_docs.len(), 4);
    let mut extensions: Vec<String> = rx_docs
        .iter()
        .map(|d| {
            assert!(
                d.last_opened_at.is_none(),
                "last_opened_at must stay NULL on import"
            );
            assert!(d.last_cursor_anchor.is_some());
            assert!(Path::new(&d.file_path).is_file());
            Path::new(&d.file_path)
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("")
                .to_owned()
        })
        .collect();
    extensions.sort();
    assert_eq!(extensions, vec!["epub", "md", "pdf", "txt"]);

    paired.session_end(&cancel).await.expect("session_end");
}

// ---------------------------------------------------------------------------
// 2. Renamed duplicates (0 file bytes via file_bytes_sent, T-34)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn e2e_renamed_duplicate_transfers_zero_file_bytes() {
    let source = PeerNode::new("src-dup");
    let receiver = PeerNode::new("dst-dup");

    let src_file = copy_fixture_to(&source.files_dir, "sample.txt", "Source Title.txt");
    let dst_file = copy_fixture_to(&receiver.files_dir, "sample.txt", "My Local Title.txt");

    let src_doc = source.register(&src_file);
    let dst_doc = receiver.register(&dst_file);

    {
        let mut db = source.db.lock().expect("lock src db");
        db.update_document_cursor(&src_doc.id, &txt_anchor(10, 20, 1), Some(0.3))
            .expect("set cursor");
        db.create_bookmark(&CreateBookmarkInput {
            document_id: src_doc.id.clone(),
            anchor: txt_anchor(30, 40, 2),
            label: Some("Synced BM".into()),
            expected_file_hash: None,
        })
        .expect("set bm");
    }

    let running = RunningSource::start(
        Arc::clone(&source.db),
        SharePermissions {
            positions: true,
            bookmarks: true,
        },
        snapshot_all(&source),
        None,
    );
    let paired = running.pair_receiver().await;
    let cancel = CancelToken::never();
    let catalog = paired.catalog(&cancel).await.expect("catalog");

    let mut plan = plan_import(
        &paired,
        &receiver.db,
        &catalog.books,
        &OrchestratorConfig::default(),
        &cancel,
        |_| {},
    )
    .await
    .expect("plan");

    let book_plan = plan.book_summary(&src_doc.file_hash).expect("book summary");
    assert_eq!(book_plan.state, BookSyncState::AlreadyPresent);
    assert!(!book_plan.needs_file_download);

    let decisions = plan.default_decisions();
    let report = execute_import(
        &paired,
        &receiver.db,
        &receiver.library,
        &mut plan,
        &decisions,
        &OrchestratorConfig::default(),
        &cancel,
        |_| {},
        |_| {},
    )
    .await;

    assert_eq!(
        running.file_bytes_sent(),
        0,
        "T-34: 0 file bytes for renamed duplicate"
    );
    assert_eq!(report.books[0].position, ComponentOutcome::Applied);
    assert_eq!(report.books[0].bookmarks, ComponentOutcome::Applied);
    assert_eq!(report.books[0].bookmark_counts.inserted, 1);

    // Local title and original path remain untouched.
    let updated = receiver
        .db
        .lock()
        .expect("lock rx db")
        .get_document(&dst_doc.id)
        .expect("get doc");
    assert_eq!(updated.title, dst_doc.title);
    assert_eq!(updated.file_path, dst_doc.file_path);
    assert_eq!(updated.last_progress, Some(0.3));
}

// ---------------------------------------------------------------------------
// 3. Missing-file restore preserving .md extension + annotations/cards/BMs
//    (T-23, R2-01, R3-08)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn e2e_missing_file_restore_preserves_md_extension_and_study_data() {
    let source = PeerNode::new("src-restore");
    let receiver = PeerNode::new("dst-restore");

    let content = b"# Study Notes\nLine two of markdown content.\nLine three.\n";
    // Source has `.txt`, receiver originally had `.md` (both `format: txt`)!
    let src_file = write_bytes(&source.files_dir, "notes.txt", content);
    let dst_file = write_bytes(&receiver.files_dir, "notes.md", content);

    let src_doc = source.register(&src_file);
    let dst_doc = receiver.register(&dst_file);

    // Receiver creates an annotation/card/node, a bookmark, and a cursor.
    let (notebook_id, created_excerpt_id) = {
        let mut db = receiver.db.lock().expect("lock rx db");
        let nb = db.create_notebook("My Study").expect("create notebook");
        let excerpt = db
            .create_excerpt(&CreateExcerptInput {
                document_id: dst_doc.id.clone(),
                notebook_id: nb.id.clone(),
                anchor: txt_anchor(0, 13, 0),
                excerpt_text: Some("# Study Notes".into()),
                excerpt_image_png: None,
                color: "#ffd43b".into(),
                parent_node_id: None,
                pos_x: 10.0,
                pos_y: 20.0,
                location_label: None,
                expected_file_hash: None,
            })
            .expect("create excerpt");
        db.create_bookmark(&CreateBookmarkInput {
            document_id: dst_doc.id.clone(),
            anchor: txt_anchor(14, 25, 1),
            label: Some("Keep Me".into()),
            expected_file_hash: None,
        })
        .expect("create rx bm");
        db.update_document_cursor(&dst_doc.id, &txt_anchor(14, 25, 1), Some(0.4))
            .expect("set rx cursor");
        (nb.id, excerpt.card.id)
    };

    // Delete the receiver's local `.md` file!
    std::fs::remove_file(&dst_file).expect("remove receiver file");

    let running = RunningSource::start(
        Arc::clone(&source.db),
        SharePermissions {
            positions: true,
            bookmarks: true,
        },
        snapshot_all(&source),
        None,
    );
    let paired = running.pair_receiver().await;
    let cancel = CancelToken::never();
    let catalog = paired.catalog(&cancel).await.expect("catalog");

    let mut plan = plan_import(
        &paired,
        &receiver.db,
        &catalog.books,
        &OrchestratorConfig::default(),
        &cancel,
        |_| {},
    )
    .await
    .expect("plan");

    let summary = plan.book_summary(&src_doc.file_hash).expect("summary");
    assert_eq!(summary.state, BookSyncState::MissingFile);
    assert!(summary.needs_file_download);

    let decisions = vec![BookImportDecision {
        book_id: src_doc.file_hash.clone(),
        import_file: true,
        restore_to_recent: false,
        import_position: false,
        import_bookmarks: true,
        selected_bookmark_indices: None,
        override_position_conflict: false,
    }];

    let mut commits = Vec::new();
    let report = execute_import(
        &paired,
        &receiver.db,
        &receiver.library,
        &mut plan,
        &decisions,
        &OrchestratorConfig::default(),
        &cancel,
        |evt| commits.push(evt),
        |_| {},
    )
    .await;

    assert_eq!(report.books[0].file, ComponentOutcome::Applied);
    assert!(matches!(
        commits[0].file_result,
        Some(ImportDocumentResult::Repaired(_))
    ));

    let db = receiver.db.lock().expect("lock rx db");
    let repaired = db.get_document(&dst_doc.id).expect("repaired doc");
    assert_eq!(
        Path::new(&repaired.file_path)
            .extension()
            .and_then(|e| e.to_str()),
        Some("md"),
        "R2-01/R3-08: restored file must preserve existing record's .md extension"
    );
    assert!(Path::new(&repaired.file_path).is_file());
    assert_eq!(repaired.last_progress, Some(0.4));

    let graph = db
        .load_notebook_graph(&notebook_id)
        .expect("notebook graph");
    assert_eq!(graph.annotations.len(), 1);
    assert_eq!(graph.cards.len(), 1);
    assert_eq!(graph.cards[0].id, created_excerpt_id);
    assert_eq!(graph.nodes.len(), 1);

    let bms = db.list_bookmarks().expect("list bms");
    assert_eq!(bms.len(), 1);
    assert_eq!(bms[0].label, "Keep Me");
}

// ---------------------------------------------------------------------------
// 4. Same-title different version (`SameTitleDifferentVersion`)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn e2e_same_title_different_version_imports_as_distinct_book() {
    let source = PeerNode::new("src-same-title");
    let receiver = PeerNode::new("dst-same-title");

    let src_file = write_bytes(
        &source.files_dir,
        "Guide.txt",
        b"Version 2 content of Guide\n",
    );
    let dst_file = write_bytes(
        &receiver.files_dir,
        "Guide.txt",
        b"Version 1 content of Guide\n",
    );

    let src_doc = source.register(&src_file);
    let _dst_doc = receiver.register(&dst_file);

    let running = RunningSource::start(
        Arc::clone(&source.db),
        SharePermissions {
            positions: true,
            bookmarks: true,
        },
        snapshot_all(&source),
        None,
    );
    let paired = running.pair_receiver().await;
    let cancel = CancelToken::never();
    let catalog = paired.catalog(&cancel).await.expect("catalog");

    let mut plan = plan_import(
        &paired,
        &receiver.db,
        &catalog.books,
        &OrchestratorConfig::default(),
        &cancel,
        |_| {},
    )
    .await
    .expect("plan");

    let summary = plan.book_summary(&src_doc.file_hash).expect("summary");
    assert_eq!(summary.state, BookSyncState::SameTitleDifferentVersion);
    assert!(summary.eligible);
    assert!(summary.needs_file_download);

    let decisions = plan.default_decisions();
    let report = execute_import(
        &paired,
        &receiver.db,
        &receiver.library,
        &mut plan,
        &decisions,
        &OrchestratorConfig::default(),
        &cancel,
        |_| {},
        |_| {},
    )
    .await;

    assert_eq!(report.books[0].file, ComponentOutcome::Applied);
    let rx_docs = receiver
        .db
        .lock()
        .expect("lock rx db")
        .list_documents()
        .expect("list");
    assert_eq!(rx_docs.len(), 2);
}

// ---------------------------------------------------------------------------
// 5. Changed local file (`LocalFileChanged` — ineligible, never relinked)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn e2e_local_file_changed_is_ineligible_at_stat_plan_and_execute() {
    let source = PeerNode::new("src-changed");
    let receiver = PeerNode::new("dst-changed");

    let content_a = b"Book A original bytes\n";
    let content_b = b"Book B original bytes\n";
    let content_c = b"Book C original bytes\n";

    let src_a = write_bytes(&source.files_dir, "a.txt", content_a);
    let src_b = write_bytes(&source.files_dir, "b.txt", content_b);
    let src_c = write_bytes(&source.files_dir, "c.txt", content_c);
    let dst_a = write_bytes(&receiver.files_dir, "a.txt", content_a);
    let dst_b = write_bytes(&receiver.files_dir, "b.txt", content_b);
    let dst_c = write_bytes(&receiver.files_dir, "c.txt", content_c);

    let sa = source.register(&src_a);
    let sb = source.register(&src_b);
    let sc = source.register(&src_c);
    let da = receiver.register(&dst_a);
    let db_doc = receiver.register(&dst_b);
    let dc = receiver.register(&dst_c);

    // Add a remote bookmark on C so execute_import wants to apply it.
    source
        .db
        .lock()
        .expect("lock src")
        .create_bookmark(&CreateBookmarkInput {
            document_id: sc.id.clone(),
            anchor: txt_anchor(0, 6, 0),
            label: Some("Should Not Apply".into()),
            expected_file_hash: None,
        })
        .expect("bm");

    // A: different size (caught cheaply by stat in classify_catalog, F-19)
    std::fs::write(&dst_a, b"Book A modified to a much longer size!!\n").expect("modify A");
    // B: exact same byte length, different content (caught in plan_import)
    std::fs::write(&dst_b, b"Book B MODIFIED bytes\n").expect("modify B");

    let running = RunningSource::start(
        Arc::clone(&source.db),
        SharePermissions {
            positions: true,
            bookmarks: true,
        },
        snapshot_all(&source),
        None,
    );
    let paired = running.pair_receiver().await;
    let cancel = CancelToken::never();
    let catalog = paired.catalog(&cancel).await.expect("catalog");

    let classified = classify_catalog(&receiver.db, &catalog.books, &ImportLimits::default())
        .await
        .expect("classify");
    let ca = classified
        .iter()
        .find(|c| c.book_id == sa.file_hash)
        .expect("ca");
    assert_eq!(ca.state, BookSyncState::LocalFileChanged);
    assert!(!ca.eligible);

    let mut plan = plan_import(
        &paired,
        &receiver.db,
        &catalog.books,
        &OrchestratorConfig::default(),
        &cancel,
        |_| {},
    )
    .await
    .expect("plan");

    assert_eq!(
        plan.book_summary(&sa.file_hash).expect("sa").state,
        BookSyncState::LocalFileChanged
    );
    assert_eq!(
        plan.book_summary(&sb.file_hash).expect("sb").state,
        BookSyncState::LocalFileChanged
    );
    assert_eq!(
        plan.book_summary(&sc.file_hash).expect("sc").state,
        BookSyncState::AlreadyPresent
    );

    // Now modify C AFTER plan_import and BEFORE execute_import!
    std::fs::write(&dst_c, b"Book C MODIFIED bytes\n").expect("modify C");

    let decisions = vec![
        BookImportDecision {
            book_id: sa.file_hash.clone(),
            import_file: true,
            restore_to_recent: false,
            import_position: true,
            import_bookmarks: true,
            selected_bookmark_indices: None,
            override_position_conflict: false,
        },
        BookImportDecision {
            book_id: sc.file_hash.clone(),
            import_file: false,
            restore_to_recent: false,
            import_position: false,
            import_bookmarks: true,
            selected_bookmark_indices: None,
            override_position_conflict: false,
        },
    ];

    let report = execute_import(
        &paired,
        &receiver.db,
        &receiver.library,
        &mut plan,
        &decisions,
        &OrchestratorConfig::default(),
        &cancel,
        |_| {},
        |_| {},
    )
    .await;

    assert_eq!(running.file_bytes_sent(), 0);
    // A was ineligible at plan time -> skipped
    assert_eq!(report.books[0].state, BookSyncState::LocalFileChanged);
    assert!(matches!(
        report.books[0].file,
        ComponentOutcome::Skipped { .. }
    ));
    // C was caught by unlocked verify_document_file during execute_import -> failed + blocked
    assert_eq!(report.books[1].state, BookSyncState::LocalFileChanged);
    assert!(matches!(
        &report.books[1].file,
        ComponentOutcome::Failed { error } if error.code == "lan_local_file_changed"
    ));
    assert!(matches!(
        report.books[1].bookmarks,
        ComponentOutcome::Blocked { .. }
    ));

    // Verify NONE of the changed documents were relinked in DB.
    let db = receiver.db.lock().expect("lock rx db");
    assert_eq!(db.get_document(&da.id).expect("da").file_hash, da.file_hash);
    assert_eq!(
        db.get_document(&db_doc.id).expect("db").file_hash,
        db_doc.file_hash
    );
    assert_eq!(db.get_document(&dc.id).expect("dc").file_hash, dc.file_hash);
    assert!(db.list_bookmarks().expect("bms").is_empty());
}

// ---------------------------------------------------------------------------
// 6. Bookmark-only & position-only updates (0 file bytes, T-34) +
//    Idempotent repeat bookmarks (T-29) + Receiver BM preservation (T-30)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn e2e_bookmark_and_position_only_idempotent_and_preserves_receiver_bookmark() {
    let source = PeerNode::new("src-bm-pos");
    let receiver = PeerNode::new("dst-bm-pos");

    let src_file = copy_fixture_to(&source.files_dir, "sample.txt", "book.txt");
    let dst_file = copy_fixture_to(&receiver.files_dir, "sample.txt", "book.txt");

    let src_doc = source.register(&src_file);
    let dst_doc = receiver.register(&dst_file);

    // Receiver already has a bookmark at offset 0..10 with a custom label.
    let rx_existing_bm = receiver
        .db
        .lock()
        .expect("lock rx")
        .create_bookmark(&CreateBookmarkInput {
            document_id: dst_doc.id.clone(),
            anchor: txt_anchor(0, 10, 0),
            label: Some("Receiver Custom Label".into()),
            expected_file_hash: None,
        })
        .expect("rx bm");

    // Source has a bookmark at the same location (offset 0..10) + a new one at 20..30 + position.
    {
        let mut db = source.db.lock().expect("lock src");
        db.create_bookmark(&CreateBookmarkInput {
            document_id: src_doc.id.clone(),
            anchor: txt_anchor(0, 10, 0),
            label: Some("Source Different Label".into()),
            expected_file_hash: None,
        })
        .expect("src bm 1");
        db.create_bookmark(&CreateBookmarkInput {
            document_id: src_doc.id.clone(),
            anchor: txt_anchor(20, 30, 2),
            label: Some("New Remote BM".into()),
            expected_file_hash: None,
        })
        .expect("src bm 2");
        db.update_document_cursor(&src_doc.id, &txt_anchor(40, 50, 4), Some(0.65))
            .expect("src cursor");
    }

    let running = RunningSource::start(
        Arc::clone(&source.db),
        SharePermissions {
            positions: true,
            bookmarks: true,
        },
        snapshot_all(&source),
        None,
    );
    let paired = running.pair_receiver().await;
    let cancel = CancelToken::never();
    let catalog = paired.catalog(&cancel).await.expect("catalog");

    let mut plan = plan_import(
        &paired,
        &receiver.db,
        &catalog.books,
        &OrchestratorConfig::default(),
        &cancel,
        |_| {},
    )
    .await
    .expect("plan");

    let summary = plan.book_summary(&src_doc.file_hash).expect("summary");
    assert_eq!(summary.bookmarks.new_count, 1);
    assert_eq!(summary.bookmarks.existing_count, 1);
    assert_eq!(summary.bookmarks.skipped_count, 0);

    // Run 1: bookmark-only (position = false)
    let bm_only = vec![BookImportDecision {
        book_id: src_doc.file_hash.clone(),
        import_file: false,
        restore_to_recent: false,
        import_position: false,
        import_bookmarks: true,
        selected_bookmark_indices: None,
        override_position_conflict: false,
    }];
    let report1 = execute_import(
        &paired,
        &receiver.db,
        &receiver.library,
        &mut plan,
        &bm_only,
        &OrchestratorConfig::default(),
        &cancel,
        |_| {},
        |_| {},
    )
    .await;
    assert_eq!(running.file_bytes_sent(), 0);
    assert_eq!(report1.books[0].bookmarks, ComponentOutcome::Applied);
    assert_eq!(report1.books[0].bookmark_counts.inserted, 1);
    assert_eq!(report1.books[0].bookmark_counts.existing, 1);
    assert!(
        receiver
            .db
            .lock()
            .expect("lock")
            .get_document(&dst_doc.id)
            .expect("doc")
            .last_cursor_anchor
            .is_none()
    );

    // T-30: Receiver's existing bookmark at same location is preserved untouched!
    let bms = receiver
        .db
        .lock()
        .expect("lock")
        .list_bookmarks()
        .expect("bms");
    assert_eq!(bms.len(), 2);
    let preserved = bms
        .iter()
        .find(|b| b.id == rx_existing_bm.id)
        .expect("preserved bm");
    assert_eq!(preserved.label, "Receiver Custom Label");
    assert_eq!(preserved.created_at, rx_existing_bm.created_at);

    // T-29: Repeating bookmark import is idempotent (0 inserted, 2 existing).
    let report2 = execute_import(
        &paired,
        &receiver.db,
        &receiver.library,
        &mut plan,
        &bm_only,
        &OrchestratorConfig::default(),
        &cancel,
        |_| {},
        |_| {},
    )
    .await;
    assert_eq!(report2.books[0].bookmark_counts.inserted, 0);
    assert_eq!(report2.books[0].bookmark_counts.existing, 2);
    assert_eq!(running.file_bytes_sent(), 0);

    // Run 3: position-only (bookmarks = false)
    let pos_only = vec![BookImportDecision {
        book_id: src_doc.file_hash.clone(),
        import_file: false,
        restore_to_recent: false,
        import_position: true,
        import_bookmarks: false,
        selected_bookmark_indices: None,
        override_position_conflict: false,
    }];
    let report3 = execute_import(
        &paired,
        &receiver.db,
        &receiver.library,
        &mut plan,
        &pos_only,
        &OrchestratorConfig::default(),
        &cancel,
        |_| {},
        |_| {},
    )
    .await;
    assert_eq!(running.file_bytes_sent(), 0);
    assert_eq!(report3.books[0].position, ComponentOutcome::Applied);
    assert_eq!(
        receiver
            .db
            .lock()
            .expect("lock")
            .get_document(&dst_doc.id)
            .expect("doc")
            .last_progress,
        Some(0.65)
    );
}

// ---------------------------------------------------------------------------
// 7. Position conflict (`lan_position_conflict`) & conflict-override
//    re-confirmation (`T-33`, `T-35`, `T-36`)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn e2e_position_conflict_and_explicit_override_reconfirmation() {
    let source = PeerNode::new("src-conflict");
    let receiver = PeerNode::new("dst-conflict");

    let src_file = copy_fixture_to(&source.files_dir, "sample.txt", "novel.txt");
    let dst_file = copy_fixture_to(&receiver.files_dir, "sample.txt", "novel.txt");

    let src_doc = source.register(&src_file);
    let dst_doc = receiver.register(&dst_file);

    source
        .db
        .lock()
        .expect("lock src")
        .update_document_cursor(&src_doc.id, &txt_anchor(50, 60, 5), Some(0.8))
        .expect("src cursor");
    receiver
        .db
        .lock()
        .expect("lock rx")
        .update_document_cursor(&dst_doc.id, &txt_anchor(0, 10, 0), Some(0.1))
        .expect("rx cursor A");

    let running = RunningSource::start(
        Arc::clone(&source.db),
        SharePermissions {
            positions: true,
            bookmarks: false,
        },
        snapshot_all(&source),
        None,
    );
    let paired = running.pair_receiver().await;
    let cancel = CancelToken::never();
    let catalog = paired.catalog(&cancel).await.expect("catalog");

    let mut plan = plan_import(
        &paired,
        &receiver.db,
        &catalog.books,
        &OrchestratorConfig::default(),
        &cancel,
        |_| {},
    )
    .await
    .expect("plan");

    assert!(
        plan.book_summary(&src_doc.file_hash)
            .expect("s")
            .position
            .differs
    );
    assert_eq!(
        plan.expected_cursor_for_tests(&src_doc.file_hash)
            .expect("expected")
            .progress,
        Some(0.1)
    );

    // Simulate a concurrent local cursor write between plan_import and execute_import (T-33).
    receiver
        .db
        .lock()
        .expect("lock rx")
        .update_document_cursor(&dst_doc.id, &txt_anchor(20, 30, 2), Some(0.45))
        .expect("rx cursor B");

    let decision = vec![BookImportDecision {
        book_id: src_doc.file_hash.clone(),
        import_file: false,
        restore_to_recent: false,
        import_position: true,
        import_bookmarks: false,
        selected_bookmark_indices: None,
        override_position_conflict: false,
    }];
    let report1 = execute_import(
        &paired,
        &receiver.db,
        &receiver.library,
        &mut plan,
        &decision,
        &OrchestratorConfig::default(),
        &cancel,
        |_| {},
        |_| {},
    )
    .await;

    assert_eq!(
        report1.books[0].position,
        ComponentOutcome::Conflict {
            code: "lan_position_conflict".into(),
            has_current_position: true,
            current_progress: Some(0.45),
        }
    );
    assert!(plan.has_pending_position_conflict(&src_doc.file_hash));
    // Local cursor B was NOT overwritten.
    assert_eq!(
        receiver
            .db
            .lock()
            .expect("lock rx")
            .get_document(&dst_doc.id)
            .expect("doc")
            .last_progress,
        Some(0.45)
    );

    // User explicitly confirms conflict override (T-35, T-36).
    let override_decision = vec![BookImportDecision {
        book_id: src_doc.file_hash.clone(),
        import_file: false,
        restore_to_recent: false,
        import_position: true,
        import_bookmarks: false,
        selected_bookmark_indices: None,
        override_position_conflict: true,
    }];
    let report2 = execute_import(
        &paired,
        &receiver.db,
        &receiver.library,
        &mut plan,
        &override_decision,
        &OrchestratorConfig::default(),
        &cancel,
        |_| {},
        |_| {},
    )
    .await;

    assert_eq!(report2.books[0].position, ComponentOutcome::Applied);
    assert!(!plan.has_pending_position_conflict(&src_doc.file_hash));
    assert_eq!(
        receiver
            .db
            .lock()
            .expect("lock rx")
            .get_document(&dst_doc.id)
            .expect("doc")
            .last_progress,
        Some(0.8)
    );
}

// ---------------------------------------------------------------------------
// 8. Mid-transfer cancellation (T-18): keeps book 1 intact, removes .part
// ---------------------------------------------------------------------------

#[tokio::test]
async fn e2e_mid_transfer_cancel_keeps_committed_book_and_cleans_part() {
    let source = PeerNode::new("src-cancel");
    let receiver = PeerNode::new("dst-cancel");

    let f1 = write_bytes(&source.files_dir, "first.txt", b"small first book\n");
    let large_payload = vec![b'x'; 256 * 1024];
    let f2 = write_bytes(&source.files_dir, "second.txt", &large_payload);

    let d1 = source.register(&f1);
    let d2 = source.register(&f2);

    // Small server chunk size so book 2 streams across many frames.
    let running = RunningSource::start(
        Arc::clone(&source.db),
        SharePermissions {
            positions: false,
            bookmarks: false,
        },
        snapshot_all(&source),
        Some(4096),
    );
    let paired = running.pair_receiver().await;
    let catalog = paired
        .catalog(&CancelToken::never())
        .await
        .expect("catalog");

    let mut plan = plan_import(
        &paired,
        &receiver.db,
        &catalog.books,
        &OrchestratorConfig::default(),
        &CancelToken::never(),
        |_| {},
    )
    .await
    .expect("plan");

    let decisions = vec![
        BookImportDecision {
            book_id: d1.file_hash.clone(),
            import_file: true,
            restore_to_recent: false,
            import_position: false,
            import_bookmarks: false,
            selected_bookmark_indices: None,
            override_position_conflict: false,
        },
        BookImportDecision {
            book_id: d2.file_hash.clone(),
            import_file: true,
            restore_to_recent: false,
            import_position: false,
            import_bookmarks: false,
            selected_bookmark_indices: None,
            override_position_conflict: false,
        },
    ];

    let (cancel_handle, cancel_token) = CancelHandle::new();
    let d2_hash = d2.file_hash.clone();

    let report = execute_import(
        &paired,
        &receiver.db,
        &receiver.library,
        &mut plan,
        &decisions,
        &OrchestratorConfig::default(),
        &cancel_token,
        |_| {},
        |progress| {
            if let ImportProgress::FileTransfer {
                book_id,
                downloaded_bytes,
                ..
            } = progress
                && book_id == d2_hash
                && downloaded_bytes > 0
            {
                cancel_handle.cancel();
            }
        },
    )
    .await;

    assert!(report.cancelled);
    assert_eq!(report.books.len(), 2);
    assert_eq!(report.books[0].file, ComponentOutcome::Applied);
    assert_eq!(report.books[1].file, ComponentOutcome::Cancelled);

    // Book 1 is committed in DB and on disk; book 2 is absent; 0 .part files remain.
    let rx_docs = receiver
        .db
        .lock()
        .expect("lock rx")
        .list_documents()
        .expect("docs");
    assert_eq!(rx_docs.len(), 1);
    assert_eq!(rx_docs[0].file_hash, d1.file_hash);
    assert!(Path::new(&rx_docs[0].file_path).is_file());
    assert_eq!(count_staging_entries(&receiver.library), 0);
}

// ---------------------------------------------------------------------------
// 9. Corrupted hash, length, and magic bytes (`T-16`, `T-20`)
// ---------------------------------------------------------------------------

struct FaultyFileApi {
    catalog_json: serde_json::Value,
    file_bytes: Vec<u8>,
    declared_length: u64,
}

impl SourceApiHandler for FaultyFileApi {
    fn catalog(
        &self,
        _auth: AuthorizedContext,
        _session: Arc<SessionManager>,
    ) -> Pin<Box<dyn Future<Output = LanResponse> + Send + 'static>> {
        let json = self.catalog_json.clone();
        Box::pin(async move { json_response(StatusCode::OK, &json) })
    }

    fn book_file(
        &self,
        _auth: AuthorizedContext,
        _sha256: String,
        _session: Arc<SessionManager>,
    ) -> Pin<Box<dyn Future<Output = LanResponse> + Send + 'static>> {
        let bytes = self.file_bytes.clone();
        let len = self.declared_length;
        Box::pin(async move {
            let body = Full::new(Bytes::from(bytes))
                .map_err(|never| match never {})
                .boxed();
            let mut resp = Response::new(body);
            *resp.status_mut() = StatusCode::OK;
            resp.headers_mut().insert(
                header::CONTENT_LENGTH,
                header::HeaderValue::from_str(&len.to_string()).expect("content-length"),
            );
            finalize_response(resp)
        })
    }

    fn book_position(
        &self,
        _auth: AuthorizedContext,
        _sha256: String,
        _session: Arc<SessionManager>,
    ) -> Pin<Box<dyn Future<Output = LanResponse> + Send + 'static>> {
        Box::pin(async move { crate::http::no_content_response() })
    }

    fn book_bookmarks(
        &self,
        _auth: AuthorizedContext,
        _sha256: String,
        _session: Arc<SessionManager>,
    ) -> Pin<Box<dyn Future<Output = LanResponse> + Send + 'static>> {
        Box::pin(
            async move { json_response(StatusCode::OK, &serde_json::json!({ "bookmarks": [] })) },
        )
    }
}

#[tokio::test]
async fn e2e_corrupted_hash_length_and_magic_rejected_and_block_dependents() {
    let cancel = CancelToken::never();

    // Case 1: Corrupted hash (same length, wrong bytes -> lan_hash_mismatch, T-16)
    {
        let receiver = PeerNode::new("dst-bad-hash");
        let expected_hash = sha256_hex(b"expected content!");
        let corrupted = b"CORRUPTED bytes!!".to_vec();
        let api = Arc::new(FaultyFileApi {
            catalog_json: serde_json::json!({
                "books": [{
                    "id": expected_hash,
                    "title": "Bad Hash",
                    "format": "txt",
                    "extension": "txt",
                    "sizeBytes": corrupted.len(),
                    "fileAvailable": true
                }]
            }),
            declared_length: corrupted.len() as u64,
            file_bytes: corrupted,
        });
        let running = RunningSource::start_with_api(
            api,
            Arc::new(AtomicU64::new(0)),
            SharePermissions {
                positions: true,
                bookmarks: true,
            },
            vec![],
        );
        let paired = running.pair_receiver().await;
        let catalog = paired.catalog(&cancel).await.expect("catalog");
        let mut plan = plan_import(
            &paired,
            &receiver.db,
            &catalog.books,
            &OrchestratorConfig::default(),
            &cancel,
            |_| {},
        )
        .await
        .expect("plan");

        let decision = vec![BookImportDecision {
            book_id: expected_hash,
            import_file: true,
            restore_to_recent: false,
            import_position: true,
            import_bookmarks: true,
            selected_bookmark_indices: None,
            override_position_conflict: false,
        }];
        let report = execute_import(
            &paired,
            &receiver.db,
            &receiver.library,
            &mut plan,
            &decision,
            &OrchestratorConfig::default(),
            &cancel,
            |_| {},
            |_| {},
        )
        .await;
        assert!(matches!(
            &report.books[0].file,
            ComponentOutcome::Failed { error } if error.code == "lan_hash_mismatch"
        ));
        assert!(matches!(
            report.books[0].position,
            ComponentOutcome::Blocked { .. }
        ));
        assert!(matches!(
            report.books[0].bookmarks,
            ComponentOutcome::Blocked { .. }
        ));
        assert_eq!(count_staging_entries(&receiver.library), 0);
    }

    // Case 2: Declared Content-Length mismatch (`lan_size_mismatch`, T-16)
    {
        let receiver = PeerNode::new("dst-bad-len");
        let payload = b"actual bytes".to_vec();
        let hash = sha256_hex(&payload);
        let api = Arc::new(FaultyFileApi {
            catalog_json: serde_json::json!({
                "books": [{
                    "id": hash,
                    "title": "Bad Len",
                    "format": "txt",
                    "extension": "txt",
                    "sizeBytes": payload.len() + 10,
                    "fileAvailable": true
                }]
            }),
            declared_length: payload.len() as u64,
            file_bytes: payload,
        });
        let running = RunningSource::start_with_api(
            api,
            Arc::new(AtomicU64::new(0)),
            SharePermissions {
                positions: false,
                bookmarks: false,
            },
            vec![],
        );
        let paired = running.pair_receiver().await;
        let catalog = paired.catalog(&cancel).await.expect("catalog");
        let mut plan = plan_import(
            &paired,
            &receiver.db,
            &catalog.books,
            &OrchestratorConfig::default(),
            &cancel,
            |_| {},
        )
        .await
        .expect("plan");
        let decisions = plan.default_decisions();
        let report = execute_import(
            &paired,
            &receiver.db,
            &receiver.library,
            &mut plan,
            &decisions,
            &OrchestratorConfig::default(),
            &cancel,
            |_| {},
            |_| {},
        )
        .await;
        assert!(matches!(
            &report.books[0].file,
            ComponentOutcome::Failed { error } if error.code == "lan_size_mismatch"
        ));
        assert_eq!(count_staging_entries(&receiver.library), 0);
    }

    // Case 3: Corrupt PDF magic bytes (`T-20`, valid SHA-256 of non-PDF bytes)
    {
        let receiver = PeerNode::new("dst-bad-magic");
        let not_a_pdf = b"NOT A REAL PDF FILE".to_vec();
        let hash = sha256_hex(&not_a_pdf);
        let api = Arc::new(FaultyFileApi {
            catalog_json: serde_json::json!({
                "books": [{
                    "id": hash,
                    "title": "Fake PDF",
                    "format": "pdf",
                    "extension": "pdf",
                    "sizeBytes": not_a_pdf.len(),
                    "fileAvailable": true
                }]
            }),
            declared_length: not_a_pdf.len() as u64,
            file_bytes: not_a_pdf,
        });
        let running = RunningSource::start_with_api(
            api,
            Arc::new(AtomicU64::new(0)),
            SharePermissions {
                positions: false,
                bookmarks: false,
            },
            vec![],
        );
        let paired = running.pair_receiver().await;
        let catalog = paired.catalog(&cancel).await.expect("catalog");
        let mut plan = plan_import(
            &paired,
            &receiver.db,
            &catalog.books,
            &OrchestratorConfig::default(),
            &cancel,
            |_| {},
        )
        .await
        .expect("plan");
        let decisions = plan.default_decisions();
        let report = execute_import(
            &paired,
            &receiver.db,
            &receiver.library,
            &mut plan,
            &decisions,
            &OrchestratorConfig::default(),
            &cancel,
            |_| {},
            |_| {},
        )
        .await;
        assert!(matches!(
            &report.books[0].file,
            ComponentOutcome::Failed { error } if error.code == "unsupported_format"
        ));
        assert_eq!(count_staging_entries(&receiver.library), 0);
    }
}

// ---------------------------------------------------------------------------
// 10. Injected ENOSPC -> `lan_disk_full` with `.part` cleanup (`T-22`)
// ---------------------------------------------------------------------------

struct DiskFullWriter {
    inner: std::fs::File,
    fail_after: usize,
    written: usize,
}

impl Write for DiskFullWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if self.written >= self.fail_after {
            return Err(io::Error::new(
                io::ErrorKind::StorageFull,
                "simulated ENOSPC",
            ));
        }
        let n = self.inner.write(buf)?;
        self.written += n;
        Ok(n)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

impl StageWriter for DiskFullWriter {
    fn sync_file(&mut self) -> io::Result<()> {
        self.inner.sync_all()
    }

    #[cfg(unix)]
    fn file_identity(&self) -> Option<synapse_core::library::FileIdentity> {
        self.inner
            .metadata()
            .ok()
            .map(|m| synapse_core::library::FileIdentity::from_metadata(&m))
    }
}

struct DiskFullStageFactory {
    fail_after: usize,
}

impl StageFactory for DiskFullStageFactory {
    fn begin_stage(
        &self,
        library: &ManagedLibrary,
        format: DocumentFormat,
        extension: &str,
        expected_hash: &str,
        expected_len: u64,
    ) -> synapse_core::CoreResult<StagedFile> {
        let fail_after = self.fail_after;
        library.begin_stage_with_writer(format, extension, expected_hash, expected_len, |path| {
            let file = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(path)?;
            Ok(Box::new(DiskFullWriter {
                inner: file,
                fail_after,
                written: 0,
            }))
        })
    }
}

#[tokio::test]
async fn e2e_injected_enospc_maps_to_lan_disk_full_and_cleans_part() {
    let source = PeerNode::new("src-enospc");
    let receiver = PeerNode::new("dst-enospc");

    let f = copy_fixture_to(&source.files_dir, "sample.txt", "big.txt");
    let doc = source.register(&f);

    let running = RunningSource::start(
        Arc::clone(&source.db),
        SharePermissions {
            positions: true,
            bookmarks: true,
        },
        snapshot_all(&source),
        Some(1024),
    );
    let paired = running.pair_receiver().await;
    let cancel = CancelToken::never();
    let catalog = paired.catalog(&cancel).await.expect("catalog");

    let mut plan = plan_import(
        &paired,
        &receiver.db,
        &catalog.books,
        &OrchestratorConfig::default(),
        &cancel,
        |_| {},
    )
    .await
    .expect("plan");

    let decision = vec![BookImportDecision {
        book_id: doc.file_hash.clone(),
        import_file: true,
        restore_to_recent: false,
        import_position: true,
        import_bookmarks: true,
        selected_bookmark_indices: None,
        override_position_conflict: false,
    }];

    let report = execute_import_with_stage_factory(
        &paired,
        &receiver.db,
        &receiver.library,
        &mut plan,
        &decision,
        &OrchestratorConfig::default(),
        &cancel,
        &DiskFullStageFactory { fail_after: 512 },
        |_| {},
        |_| {},
    )
    .await;

    assert!(matches!(
        &report.books[0].file,
        ComponentOutcome::Failed { error } if error.code == "lan_disk_full"
    ));
    assert!(matches!(
        report.books[0].position,
        ComponentOutcome::Blocked { .. }
    ));
    assert!(matches!(
        report.books[0].bookmarks,
        ComponentOutcome::Blocked { .. }
    ));
    assert_eq!(count_staging_entries(&receiver.library), 0);
    assert!(
        receiver
            .db
            .lock()
            .expect("lock")
            .list_documents()
            .expect("docs")
            .is_empty()
    );
}

// ---------------------------------------------------------------------------
// 11. Source file changed or relinked mid-session -> `409 lan_source_changed`
//     (`T-17`, `R3-03`)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn e2e_source_changed_or_relinked_mid_session_returns_lan_source_changed() {
    let source = PeerNode::new("src-mutated");
    let receiver = PeerNode::new("dst-mutated");

    let f1 = write_bytes(&source.files_dir, "one.txt", b"original book one\n");
    let f2 = write_bytes(&source.files_dir, "two.txt", b"original book two\n");
    let f3 = write_bytes(&source.files_dir, "three.txt", b"original book three\n");

    let d1 = source.register(&f1);
    let d2 = source.register(&f2);
    let d3 = source.register(&f3);

    let running = RunningSource::start(
        Arc::clone(&source.db),
        SharePermissions {
            positions: true,
            bookmarks: true,
        },
        snapshot_all(&source),
        None,
    );
    let paired = running.pair_receiver().await;
    let cancel = CancelToken::never();
    let catalog = paired.catalog(&cancel).await.expect("catalog");

    let mut plan = plan_import(
        &paired,
        &receiver.db,
        &catalog.books,
        &OrchestratorConfig::default(),
        &cancel,
        |_| {},
    )
    .await
    .expect("plan");

    // Mutate book 1 on disk AND relink book 2 in source DB mid-session!
    std::fs::write(&f1, b"mutated book one on disk\n").expect("mutate f1");
    let replacement = write_bytes(&source.files_dir, "two-v2.txt", b"relinked book two\n");
    source
        .db
        .lock()
        .expect("lock src")
        .relink_document(&d2.id, &replacement)
        .expect("relink d2");

    let decisions = vec![
        BookImportDecision {
            book_id: d1.file_hash.clone(),
            import_file: true,
            restore_to_recent: false,
            import_position: false,
            import_bookmarks: false,
            selected_bookmark_indices: None,
            override_position_conflict: false,
        },
        BookImportDecision {
            book_id: d2.file_hash.clone(),
            import_file: true,
            restore_to_recent: false,
            import_position: false,
            import_bookmarks: false,
            selected_bookmark_indices: None,
            override_position_conflict: false,
        },
        BookImportDecision {
            book_id: d3.file_hash.clone(),
            import_file: true,
            restore_to_recent: false,
            import_position: false,
            import_bookmarks: false,
            selected_bookmark_indices: None,
            override_position_conflict: false,
        },
    ];

    let report = execute_import(
        &paired,
        &receiver.db,
        &receiver.library,
        &mut plan,
        &decisions,
        &OrchestratorConfig::default(),
        &cancel,
        |_| {},
        |_| {},
    )
    .await;

    assert!(matches!(
        &report.books[0].file,
        ComponentOutcome::Failed { error } if error.code == "lan_source_changed"
    ));
    assert!(matches!(
        &report.books[1].file,
        ComponentOutcome::Failed { error } if error.code == "lan_source_changed"
    ));
    // Book 3 still succeeds!
    assert_eq!(report.books[2].file, ComponentOutcome::Applied);
    assert!(report.session_error.is_none());
}

// ---------------------------------------------------------------------------
// 12. Expired / revoked session mid-run (`T-02`)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn e2e_revoked_session_mid_run_aborts_remaining_books_cleanly() {
    let source = PeerNode::new("src-revoke");
    let receiver = PeerNode::new("dst-revoke");

    let f1 = write_bytes(&source.files_dir, "b1.txt", b"book one content\n");
    let f2 = write_bytes(&source.files_dir, "b2.txt", b"book two content\n");
    let f3 = write_bytes(&source.files_dir, "b3.txt", b"book three content\n");

    let d1 = source.register(&f1);
    let d2 = source.register(&f2);
    let d3 = source.register(&f3);

    let running = RunningSource::start(
        Arc::clone(&source.db),
        SharePermissions {
            positions: false,
            bookmarks: false,
        },
        snapshot_all(&source),
        None,
    );
    let paired = running.pair_receiver().await;
    let cancel = CancelToken::never();
    let catalog = paired.catalog(&cancel).await.expect("catalog");

    let mut plan = plan_import(
        &paired,
        &receiver.db,
        &catalog.books,
        &OrchestratorConfig::default(),
        &cancel,
        |_| {},
    )
    .await
    .expect("plan");

    let decisions = vec![
        BookImportDecision {
            book_id: d1.file_hash.clone(),
            import_file: true,
            restore_to_recent: false,
            import_position: false,
            import_bookmarks: false,
            selected_bookmark_indices: None,
            override_position_conflict: false,
        },
        BookImportDecision {
            book_id: d2.file_hash.clone(),
            import_file: true,
            restore_to_recent: false,
            import_position: false,
            import_bookmarks: false,
            selected_bookmark_indices: None,
            override_position_conflict: false,
        },
        BookImportDecision {
            book_id: d3.file_hash.clone(),
            import_file: true,
            restore_to_recent: false,
            import_position: false,
            import_bookmarks: false,
            selected_bookmark_indices: None,
            override_position_conflict: false,
        },
    ];

    let session = Arc::clone(&running.session);
    let report = execute_import(
        &paired,
        &receiver.db,
        &receiver.library,
        &mut plan,
        &decisions,
        &OrchestratorConfig::default(),
        &cancel,
        move |_commit| {
            // Expire/revoke the token locally right after book 1 commits so the
            // HTTP server deterministically returns 410 `lan_auth_expired`.
            session.revoke_local();
        },
        |_| {},
    )
    .await;

    assert_eq!(
        report.books.len(),
        2,
        "book 3 must not be attempted after session revoke"
    );
    assert_eq!(report.books[0].file, ComponentOutcome::Applied);
    assert!(matches!(
        &report.books[1].file,
        ComponentOutcome::Failed { error } if error.code == "lan_auth_expired"
    ));
    assert_eq!(
        report.session_error.as_ref().map(|e| e.code.as_str()),
        Some("lan_auth_expired")
    );
    let rx_docs = receiver
        .db
        .lock()
        .expect("lock")
        .list_documents()
        .expect("docs");
    assert_eq!(rx_docs.len(), 1);
    assert_eq!(rx_docs[0].file_hash, d1.file_hash);

    // Also verify full listener stop (`session.revoke()`) mid-run terminates
    // cleanly with a session-fatal error (`lan_source_stopped` or `lan_auth_expired`).
    let receiver2 = PeerNode::new("dst-revoke-stop");
    let running2 = RunningSource::start(
        Arc::clone(&source.db),
        SharePermissions {
            positions: false,
            bookmarks: false,
        },
        snapshot_all(&source),
        None,
    );
    let paired2 = running2.pair_receiver().await;
    let catalog2 = paired2.catalog(&cancel).await.expect("catalog2");
    let mut plan2 = plan_import(
        &paired2,
        &receiver2.db,
        &catalog2.books,
        &OrchestratorConfig::default(),
        &cancel,
        |_| {},
    )
    .await
    .expect("plan2");
    let session2 = Arc::clone(&running2.session);
    let report2 = execute_import(
        &paired2,
        &receiver2.db,
        &receiver2.library,
        &mut plan2,
        &decisions,
        &OrchestratorConfig::default(),
        &cancel,
        move |_commit| {
            session2.revoke();
        },
        |_| {},
    )
    .await;
    assert_eq!(report2.books.len(), 2);
    assert_eq!(report2.books[0].file, ComponentOutcome::Applied);
    assert!(matches!(
        report2.session_error.as_ref().map(|e| e.code.as_str()),
        Some("lan_source_stopped" | "lan_auth_expired")
    ));
}

// ---------------------------------------------------------------------------
// 13. Forward-compatible protocol skew / unknown wire fields / unknown future
//     anchor format skipping per entry (`T-51`, `T-52`, `R2-05`)
// ---------------------------------------------------------------------------

struct ForwardCompatApi {
    txt_bytes: Vec<u8>,
    txt_hash: String,
    future_hash: String,
}

impl SourceApiHandler for ForwardCompatApi {
    fn catalog(
        &self,
        _auth: AuthorizedContext,
        _session: Arc<SessionManager>,
    ) -> Pin<Box<dyn Future<Output = LanResponse> + Send + 'static>> {
        let json = serde_json::json!({
            "books": [
                {
                    "id": self.txt_hash,
                    "title": "Forward Compat TXT",
                    "format": "txt",
                    "extension": "txt",
                    "sizeBytes": self.txt_bytes.len(),
                    "fileAvailable": true,
                    "hasPosition": true,
                    "bookmarkCount": 3,
                    "unknownFutureField": { "nested": true }
                },
                {
                    "id": self.future_hash,
                    "title": "Future Comic Format",
                    "format": "cbz",
                    "extension": "cbz",
                    "sizeBytes": 128,
                    "fileAvailable": true
                }
            ],
            "catalogVersionHint": "v1.2"
        });
        Box::pin(async move { json_response(StatusCode::OK, &json) })
    }

    fn book_file(
        &self,
        _auth: AuthorizedContext,
        _sha256: String,
        _session: Arc<SessionManager>,
    ) -> Pin<Box<dyn Future<Output = LanResponse> + Send + 'static>> {
        let bytes = self.txt_bytes.clone();
        Box::pin(async move {
            let len = bytes.len();
            let body = Full::new(Bytes::from(bytes))
                .map_err(|never| match never {})
                .boxed();
            let mut resp = Response::new(body);
            *resp.status_mut() = StatusCode::OK;
            resp.headers_mut().insert(
                header::CONTENT_LENGTH,
                header::HeaderValue::from_str(&len.to_string()).expect("len"),
            );
            finalize_response(resp)
        })
    }

    fn book_position(
        &self,
        _auth: AuthorizedContext,
        _sha256: String,
        _session: Arc<SessionManager>,
    ) -> Pin<Box<dyn Future<Output = LanResponse> + Send + 'static>> {
        let json = serde_json::json!({
            "anchor": { "format": "future_ast_v9", "nodeId": "n-42" },
            "progress": 0.5,
            "futureMeta": "ignored"
        });
        Box::pin(async move { json_response(StatusCode::OK, &json) })
    }

    fn book_bookmarks(
        &self,
        _auth: AuthorizedContext,
        _sha256: String,
        _session: Arc<SessionManager>,
    ) -> Pin<Box<dyn Future<Output = LanResponse> + Send + 'static>> {
        let json = serde_json::json!({
            "bookmarks": [
                {
                    "anchor": { "format": "txt", "startByteOffset": 0, "endByteOffset": 5, "lineIndex": 0 },
                    "label": "Valid BM",
                    "createdAt": "2026-11-01T00:00:00Z",
                    "extraField": 123
                },
                {
                    "anchor": { "format": "future_ast_v9", "nodeId": "n-99" },
                    "label": "Future Anchor BM",
                    "createdAt": "2026-11-01T00:00:00Z"
                },
                {
                    "anchor": { "format": "pdf", "pageIndex": 0, "rects": [{"x": 0.1, "y": 0.1, "width": 0.2, "height": 0.2}] },
                    "label": "Wrong Format BM",
                    "createdAt": "2026-11-01T00:00:00Z"
                }
            ],
            "extraTopLevel": true
        });
        Box::pin(async move { json_response(StatusCode::OK, &json) })
    }
}

#[tokio::test]
async fn e2e_forward_compat_unknown_fields_and_future_anchors_skip_per_entry() {
    let receiver = PeerNode::new("dst-fwd-compat");
    let txt_bytes = b"Hello forward compatible world\n".to_vec();
    let txt_hash = sha256_hex(&txt_bytes);
    let future_hash = sha256_hex(b"future cbz bytes");

    let api = Arc::new(ForwardCompatApi {
        txt_bytes,
        txt_hash: txt_hash.clone(),
        future_hash: future_hash.clone(),
    });
    let running = RunningSource::start_with_api(
        api,
        Arc::new(AtomicU64::new(0)),
        SharePermissions {
            positions: true,
            bookmarks: true,
        },
        vec![],
    );
    let paired = running.pair_receiver().await;
    let cancel = CancelToken::never();
    let catalog = paired.catalog(&cancel).await.expect("catalog");
    assert_eq!(catalog.books.len(), 2);

    let mut plan = plan_import(
        &paired,
        &receiver.db,
        &catalog.books,
        &OrchestratorConfig::default(),
        &cancel,
        |_| {},
    )
    .await
    .expect("plan");

    // Unknown future book format -> FormatMismatch (ineligible)
    let cbz_plan = plan.book_summary(&future_hash).expect("cbz");
    assert_eq!(cbz_plan.state, BookSyncState::FormatMismatch);
    assert!(!cbz_plan.eligible);

    // Valid TXT book: future position anchor skipped cleanly; 1 valid BM + 2 skipped BMs
    let txt_plan = plan.book_summary(&txt_hash).expect("txt");
    assert_eq!(txt_plan.state, BookSyncState::New);
    assert!(!txt_plan.position.remote_available);
    assert!(txt_plan.position.skipped_reason.is_some());
    assert_eq!(txt_plan.bookmarks.new_count, 1);
    assert_eq!(txt_plan.bookmarks.skipped_count, 2);
    assert!(matches!(
        txt_plan.bookmarks.entries[1].status,
        PlannedBookmarkStatus::Skipped {
            reason: BookmarkPlanSkipReason::UnsupportedAnchor { .. }
        }
    ));
    assert!(matches!(
        txt_plan.bookmarks.entries[2].status,
        PlannedBookmarkStatus::Skipped {
            reason: BookmarkPlanSkipReason::FormatMismatch
        }
    ));

    let decisions = plan.default_decisions();
    let report = execute_import(
        &paired,
        &receiver.db,
        &receiver.library,
        &mut plan,
        &decisions,
        &OrchestratorConfig::default(),
        &cancel,
        |_| {},
        |_| {},
    )
    .await;

    assert_eq!(report.books.len(), 1);
    assert_eq!(report.books[0].file, ComponentOutcome::Applied);
    assert_eq!(report.books[0].bookmarks, ComponentOutcome::Applied);
    assert_eq!(report.books[0].bookmark_counts.inserted, 1);
    assert_eq!(report.books[0].bookmark_counts.skipped, 1);
}

// ---------------------------------------------------------------------------
// 14. Planner bounded concurrency (`<= 2`) & cancellation (`R3-02`)
// ---------------------------------------------------------------------------

struct ConcurrencyTrackingApi {
    books: Vec<serde_json::Value>,
    in_flight: Arc<AtomicUsize>,
    max_in_flight: Arc<AtomicUsize>,
    delay: Duration,
}

impl SourceApiHandler for ConcurrencyTrackingApi {
    fn catalog(
        &self,
        _auth: AuthorizedContext,
        _session: Arc<SessionManager>,
    ) -> Pin<Box<dyn Future<Output = LanResponse> + Send + 'static>> {
        let json = serde_json::json!({ "books": self.books });
        Box::pin(async move { json_response(StatusCode::OK, &json) })
    }

    fn book_file(
        &self,
        _auth: AuthorizedContext,
        _sha256: String,
        _session: Arc<SessionManager>,
    ) -> Pin<Box<dyn Future<Output = LanResponse> + Send + 'static>> {
        Box::pin(async move { crate::http::no_content_response() })
    }

    fn book_position(
        &self,
        _auth: AuthorizedContext,
        _sha256: String,
        _session: Arc<SessionManager>,
    ) -> Pin<Box<dyn Future<Output = LanResponse> + Send + 'static>> {
        let in_flight = Arc::clone(&self.in_flight);
        let max_in_flight = Arc::clone(&self.max_in_flight);
        let delay = self.delay;
        Box::pin(async move {
            let cur = in_flight.fetch_add(1, Ordering::SeqCst) + 1;
            max_in_flight.fetch_max(cur, Ordering::SeqCst);
            tokio::time::sleep(delay).await;
            in_flight.fetch_sub(1, Ordering::SeqCst);
            crate::http::no_content_response()
        })
    }

    fn book_bookmarks(
        &self,
        _auth: AuthorizedContext,
        _sha256: String,
        _session: Arc<SessionManager>,
    ) -> Pin<Box<dyn Future<Output = LanResponse> + Send + 'static>> {
        let in_flight = Arc::clone(&self.in_flight);
        let max_in_flight = Arc::clone(&self.max_in_flight);
        let delay = self.delay;
        Box::pin(async move {
            let cur = in_flight.fetch_add(1, Ordering::SeqCst) + 1;
            max_in_flight.fetch_max(cur, Ordering::SeqCst);
            tokio::time::sleep(delay).await;
            in_flight.fetch_sub(1, Ordering::SeqCst);
            json_response(StatusCode::OK, &serde_json::json!({ "bookmarks": [] }))
        })
    }
}

#[tokio::test]
async fn e2e_planner_bounds_concurrency_to_2_and_supports_cancellation() {
    let receiver = PeerNode::new("dst-concurrency");
    let books: Vec<serde_json::Value> = (0..6)
        .map(|i| {
            let hash = sha256_hex(format!("book-{i}").as_bytes());
            serde_json::json!({
                "id": hash,
                "title": format!("Book {i}"),
                "format": "txt",
                "extension": "txt",
                "sizeBytes": 6,
                "fileAvailable": true,
                "hasPosition": true,
                "bookmarkCount": 1
            })
        })
        .collect();

    let in_flight = Arc::new(AtomicUsize::new(0));
    let max_in_flight = Arc::new(AtomicUsize::new(0));
    let api = Arc::new(ConcurrencyTrackingApi {
        books,
        in_flight: Arc::clone(&in_flight),
        max_in_flight: Arc::clone(&max_in_flight),
        delay: Duration::from_millis(25),
    });

    let running = RunningSource::start_with_api(
        api,
        Arc::new(AtomicU64::new(0)),
        SharePermissions {
            positions: true,
            bookmarks: true,
        },
        vec![],
    );
    let paired = running.pair_receiver().await;
    let catalog = paired
        .catalog(&CancelToken::never())
        .await
        .expect("catalog");

    // Requesting concurrency 8 must be clamped to MAX_PLANNER_CONCURRENCY (2).
    let cfg = OrchestratorConfig {
        max_planner_concurrency: 8,
        ..OrchestratorConfig::default()
    };
    let plan = plan_import(
        &paired,
        &receiver.db,
        &catalog.books,
        &cfg,
        &CancelToken::never(),
        |_| {},
    )
    .await
    .expect("plan");
    assert_eq!(plan.summary().books.len(), 6);
    assert!(
        max_in_flight.load(Ordering::SeqCst) <= MAX_PLANNER_CONCURRENCY,
        "R3-02: planner concurrency exceeded 2 (observed {})",
        max_in_flight.load(Ordering::SeqCst)
    );

    // Cancel plan_import mid-flight after the first book finishes.
    let (cancel_handle, cancel_token) = CancelHandle::new();
    let cancelled_res = plan_import(
        &paired,
        &receiver.db,
        &catalog.books,
        &cfg,
        &cancel_token,
        |progress| {
            if progress.completed_books >= 1 {
                cancel_handle.cancel();
            }
        },
    )
    .await;
    assert!(matches!(cancelled_res, Err(LanError::Cancelled)));
}

// ---------------------------------------------------------------------------
// 15. Strict address validation (`T-57`)
// ---------------------------------------------------------------------------

#[test]
fn e2e_strict_address_validation_rejects_non_lan_and_loopback() {
    for invalid in [
        "127.0.0.1:49319",
        "localhost:49319",
        "example.com:49319",
        "8.8.8.8:49319",
        "100.64.0.1:49319",
        "0.0.0.0:49319",
        "224.0.0.1:49319",
        "[::1]:49319",
    ] {
        let err = LanClient::with_defaults(invalid).expect_err(&format!("must reject {invalid}"));
        assert_eq!(
            err.code(),
            "lan_address_invalid",
            "unexpected code for {invalid}"
        );
    }

    for valid in [
        "192.168.1.10",
        "10.0.0.5:49320",
        "172.16.4.8:49319",
        "169.254.1.2:49319",
    ] {
        assert!(
            LanClient::with_defaults(valid).is_ok(),
            "must accept valid LAN literal {valid}"
        );
    }
}

// ---------------------------------------------------------------------------
// 16. Per-book commit callback ordering (`R2-07`): fires BEFORE BookCompleted
// ---------------------------------------------------------------------------

#[tokio::test]
async fn e2e_commit_callback_fires_before_book_completed_progress_event() {
    let source = PeerNode::new("src-order");
    let receiver = PeerNode::new("dst-order");

    let f1 = write_bytes(&source.files_dir, "first.txt", b"first book\n");
    let f2 = write_bytes(&source.files_dir, "second.txt", b"second book\n");
    let d1 = source.register(&f1);
    let d2 = source.register(&f2);

    let running = RunningSource::start(
        Arc::clone(&source.db),
        SharePermissions {
            positions: false,
            bookmarks: false,
        },
        snapshot_all(&source),
        None,
    );
    let paired = running.pair_receiver().await;
    let cancel = CancelToken::never();
    let catalog = paired.catalog(&cancel).await.expect("catalog");

    let mut plan = plan_import(
        &paired,
        &receiver.db,
        &catalog.books,
        &OrchestratorConfig::default(),
        &cancel,
        |_| {},
    )
    .await
    .expect("plan");

    let decisions = vec![
        BookImportDecision {
            book_id: d1.file_hash.clone(),
            import_file: true,
            restore_to_recent: false,
            import_position: false,
            import_bookmarks: false,
            selected_bookmark_indices: None,
            override_position_conflict: false,
        },
        BookImportDecision {
            book_id: d2.file_hash.clone(),
            import_file: true,
            restore_to_recent: false,
            import_position: false,
            import_bookmarks: false,
            selected_bookmark_indices: None,
            override_position_conflict: false,
        },
    ];

    let events: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let events_commit = Arc::clone(&events);
    let events_progress = Arc::clone(&events);

    let report = execute_import(
        &paired,
        &receiver.db,
        &receiver.library,
        &mut plan,
        &decisions,
        &OrchestratorConfig::default(),
        &cancel,
        move |evt: BookCommitEvent| {
            // File must already exist on disk when on_commit fires (so asset grant succeeds).
            assert!(Path::new(&evt.document.file_path).is_file());
            events_commit
                .lock()
                .expect("lock")
                .push(format!("commit:{}", evt.book_id));
        },
        move |progress| {
            if let ImportProgress::BookCompleted { book_id, .. } = progress {
                events_progress
                    .lock()
                    .expect("lock")
                    .push(format!("completed:{book_id}"));
            }
        },
    )
    .await;

    assert_eq!(report.books.len(), 2);
    let log = events.lock().expect("lock");
    assert_eq!(
        *log,
        vec![
            format!("commit:{}", d1.file_hash),
            format!("completed:{}", d1.file_hash),
            format!("commit:{}", d2.file_hash),
            format!("completed:{}", d2.file_hash),
        ],
        "R2-07: on_commit must fire strictly before BookCompleted for every book"
    );
}

fn count_library_entries(library: &ManagedLibrary) -> usize {
    let dir = library.library_dir();
    if !dir.exists() {
        return 0;
    }
    std::fs::read_dir(&dir)
        .expect("read library dir")
        .filter_map(Result::ok)
        .count()
}

// ---------------------------------------------------------------------------
// 17. #160 P1 regression: relinking the same document_id to a different file
//     after preview OR between file verification and DB metadata writes must
//     return LocalFileChanged and block both position and bookmark writes.
// ---------------------------------------------------------------------------

#[tokio::test]
async fn e2e_relink_after_preview_and_mid_execute_blocks_position_and_bookmarks() {
    let source = PeerNode::new("relink-guard-src");
    let receiver = PeerNode::new("relink-guard-dst");

    let src_txt = copy_fixture_to(&source.files_dir, "sample.txt", "v1.txt");
    let dst_txt_v1 = copy_fixture_to(&receiver.files_dir, "sample.txt", "v1-local.txt");
    let dst_txt_v2 = receiver.files_dir.join("v2-relinked.txt");
    std::fs::write(
        &dst_txt_v2,
        "Completely different second edition book text for relink identity guard.\n",
    )
    .expect("write v2");

    let src_doc = source.register(&src_txt);
    let dst_doc = receiver.register(&dst_txt_v1);

    let remote_cursor = txt_anchor(30, 50, 1);
    let local_initial = txt_anchor(5, 10, 0);
    {
        let mut db = source.db.lock().expect("lock");
        db.update_document_cursor(&src_doc.id, &remote_cursor, Some(0.85))
            .expect("set remote cursor");
        db.create_bookmark(&CreateBookmarkInput {
            document_id: src_doc.id.clone(),
            anchor: txt_anchor(40, 55, 2),
            label: Some("Source V1 Bookmark".into()),
            expected_file_hash: None,
        })
        .expect("set remote bookmark");
    }
    {
        let db = receiver.db.lock().expect("lock");
        db.update_document_cursor(&dst_doc.id, &local_initial, Some(0.1))
            .expect("set local cursor");
    }

    let server = RunningSource::start(
        Arc::clone(&source.db),
        SharePermissions {
            positions: true,
            bookmarks: true,
        },
        vec![SnapshotBook {
            document_id: src_doc.id.clone(),
            snapshot_file_hash: src_doc.file_hash.clone(),
        }],
        None,
    );
    let paired = server.pair_receiver().await;
    let cancel = CancelToken::never();
    let catalog = paired.catalog(&cancel).await.expect("catalog");

    // --- Path A: relink AFTER plan_import and BEFORE execute_import ---
    let mut plan_a = plan_import(
        &paired,
        &receiver.db,
        &catalog.books,
        &OrchestratorConfig::default(),
        &cancel,
        |_| {},
    )
    .await
    .expect("plan A");

    {
        let mut db = receiver.db.lock().expect("lock");
        let relinked = db
            .relink_document(&dst_doc.id, &dst_txt_v2)
            .expect("relink to v2");
        assert_ne!(relinked.document.file_hash, src_doc.file_hash);
    }

    let decision = vec![BookImportDecision {
        book_id: src_doc.file_hash.clone(),
        import_file: false,
        restore_to_recent: false,
        import_position: true,
        import_bookmarks: true,
        selected_bookmark_indices: None,
        override_position_conflict: false,
    }];

    let report_a = execute_import(
        &paired,
        &receiver.db,
        &receiver.library,
        &mut plan_a,
        &decision,
        &OrchestratorConfig::default(),
        &cancel,
        |_| {},
        |_| {},
    )
    .await;

    let res_a = &report_a.books[0];
    assert_eq!(res_a.state, BookSyncState::LocalFileChanged);
    assert!(matches!(
        &res_a.file,
        ComponentOutcome::Failed { error } if error.code == "lan_local_file_changed"
    ));
    assert!(matches!(res_a.position, ComponentOutcome::Blocked { .. }));
    assert!(matches!(res_a.bookmarks, ComponentOutcome::Blocked { .. }));

    {
        let db = receiver.db.lock().expect("lock");
        let current = db.get_document(&dst_doc.id).expect("get doc");
        assert_eq!(
            current.last_progress, None,
            "relink cleared v1 cursor and execute_import must not write remote v1 cursor onto v2"
        );
        assert!(db.list_bookmarks().expect("list bms").is_empty());
    }

    // --- Path B: relink in the race window BETWEEN verify_document_file and DB writes ---
    {
        // Restore v1 so preview and file verification both succeed cleanly.
        let mut db = receiver.db.lock().expect("lock");
        db.relink_document(&dst_doc.id, &dst_txt_v1)
            .expect("relink back to v1");
    }

    let mut plan_b = plan_import(
        &paired,
        &receiver.db,
        &catalog.books,
        &OrchestratorConfig::default(),
        &cancel,
        |_| {},
    )
    .await
    .expect("plan B");

    let db_for_hook = Arc::clone(&receiver.db);
    let v2_for_hook = dst_txt_v2.clone();
    let hooks = ExecuteTestHooks {
        before_metadata_writes: Some(Arc::new(move |_book_id, doc_id| {
            let mut db = db_for_hook.lock().expect("lock");
            db.relink_document(doc_id, &v2_for_hook)
                .expect("mid-execute relink to v2");
        })),
        ..ExecuteTestHooks::default()
    };

    let report_b = execute_import_with_test_hooks(
        &paired,
        &receiver.db,
        &receiver.library,
        &mut plan_b,
        &decision,
        &OrchestratorConfig::default(),
        &cancel,
        &DefaultStageFactory,
        &hooks,
        |_| {},
        |_| {},
    )
    .await;

    let res_b = &report_b.books[0];
    assert_eq!(res_b.state, BookSyncState::LocalFileChanged);
    assert!(matches!(
        &res_b.position,
        ComponentOutcome::Failed { error } if error.code == "lan_local_file_changed"
    ));
    assert!(matches!(res_b.bookmarks, ComponentOutcome::Blocked { .. }));

    {
        let db = receiver.db.lock().expect("lock");
        let current = db.get_document(&dst_doc.id).expect("get doc");
        assert_eq!(
            current.last_progress, None,
            "relinked v2 document must not receive remote v1 cursor"
        );
        assert!(
            db.list_bookmarks().expect("list bms").is_empty(),
            "relinked v2 document must receive zero v1 bookmarks"
        );
    }

    assert_eq!(server.file_bytes_sent(), 0);
}

// ---------------------------------------------------------------------------
// 18. #160 P1 regression: first execution with override_position_conflict=true
//     must NOT skip conflict confirmation; subsequent page turns after conflict
//     must trigger a fresh conflict instead of blindly overwriting.
// ---------------------------------------------------------------------------

#[tokio::test]
async fn e2e_first_run_override_flag_does_not_skip_conflict_and_recheck_catches_subsequent_turn() {
    let source = PeerNode::new("conflict-strict-src");
    let receiver = PeerNode::new("conflict-strict-dst");

    let src_txt = copy_fixture_to(&source.files_dir, "sample.txt", "conflict.txt");
    let dst_txt = copy_fixture_to(&receiver.files_dir, "sample.txt", "conflict.txt");
    let src_doc = source.register(&src_txt);
    let dst_doc = receiver.register(&dst_txt);

    let remote_anchor = txt_anchor(80, 100, 3);
    {
        let db = source.db.lock().expect("lock");
        db.update_document_cursor(&src_doc.id, &remote_anchor, Some(0.9))
            .expect("remote cursor");
    }
    {
        let db = receiver.db.lock().expect("lock");
        db.update_document_cursor(&dst_doc.id, &txt_anchor(5, 10, 0), Some(0.1))
            .expect("initial local cursor");
    }

    let server = RunningSource::start(
        Arc::clone(&source.db),
        SharePermissions {
            positions: true,
            bookmarks: false,
        },
        vec![SnapshotBook {
            document_id: src_doc.id.clone(),
            snapshot_file_hash: src_doc.file_hash.clone(),
        }],
        None,
    );
    let paired = server.pair_receiver().await;
    let cancel = CancelToken::never();
    let catalog = paired.catalog(&cancel).await.expect("catalog");

    let mut plan = plan_import(
        &paired,
        &receiver.db,
        &catalog.books,
        &OrchestratorConfig::default(),
        &cancel,
        |_| {},
    )
    .await
    .expect("plan");

    // Advance local cursor after preview: 0.1 -> 0.45.
    {
        let db = receiver.db.lock().expect("lock");
        db.update_document_cursor(&dst_doc.id, &txt_anchor(25, 35, 1), Some(0.45))
            .expect("advance to 0.45");
    }

    let override_decision = vec![BookImportDecision {
        book_id: src_doc.file_hash.clone(),
        import_file: false,
        restore_to_recent: false,
        import_position: true,
        import_bookmarks: false,
        selected_bookmark_indices: None,
        override_position_conflict: true,
    }];

    // Path 1: First execution passing override_position_conflict=true MUST
    // still compare against the preview snapshot (0.1) and return Conflict(0.45).
    let run1 = execute_import(
        &paired,
        &receiver.db,
        &receiver.library,
        &mut plan,
        &override_decision,
        &OrchestratorConfig::default(),
        &cancel,
        |_| {},
        |_| {},
    )
    .await;
    assert!(matches!(
        &run1.books[0].position,
        ComponentOutcome::Conflict {
            code,
            has_current_position: true,
            current_progress: Some(p),
        } if code == "lan_position_conflict" && (*p - 0.45).abs() < 1e-6
    ));
    assert!(plan.has_pending_position_conflict(&src_doc.file_hash));
    assert_eq!(
        receiver
            .db
            .lock()
            .expect("lock")
            .get_document(&dst_doc.id)
            .expect("doc")
            .last_progress,
        Some(0.45)
    );

    // Path 2: User flips another page after seeing the conflict (0.45 -> 0.70);
    // retrying with override_position_conflict=true must detect the fresh change
    // and return a NEW Conflict(0.70) instead of overwriting.
    {
        let db = receiver.db.lock().expect("lock");
        db.update_document_cursor(&dst_doc.id, &txt_anchor(50, 60, 2), Some(0.70))
            .expect("advance to 0.70");
    }

    let run2 = execute_import(
        &paired,
        &receiver.db,
        &receiver.library,
        &mut plan,
        &override_decision,
        &OrchestratorConfig::default(),
        &cancel,
        |_| {},
        |_| {},
    )
    .await;
    assert!(matches!(
        &run2.books[0].position,
        ComponentOutcome::Conflict {
            code,
            has_current_position: true,
            current_progress: Some(p),
        } if code == "lan_position_conflict" && (*p - 0.70).abs() < 1e-6
    ));
    assert_eq!(
        receiver
            .db
            .lock()
            .expect("lock")
            .get_document(&dst_doc.id)
            .expect("doc")
            .last_progress,
        Some(0.70)
    );

    // Path 3: User confirms without further edits -> succeeds against recorded 0.70 snapshot.
    let run3 = execute_import(
        &paired,
        &receiver.db,
        &receiver.library,
        &mut plan,
        &override_decision,
        &OrchestratorConfig::default(),
        &cancel,
        |_| {},
        |_| {},
    )
    .await;
    assert_eq!(run3.books[0].position, ComponentOutcome::Applied);
    assert!(!plan.has_pending_position_conflict(&src_doc.file_hash));
    assert_eq!(
        receiver
            .db
            .lock()
            .expect("lock")
            .get_document(&dst_doc.id)
            .expect("doc")
            .last_progress,
        Some(0.9)
    );

    assert_eq!(server.file_bytes_sent(), 0);
}

// ---------------------------------------------------------------------------
// 19. #160 P2 regression: per-bookmark deselection by preview index, repeat
//     idempotency, delete + re-preview re-selection, invalid index rejection,
//     and 0 file bytes transferred throughout (#146).
// ---------------------------------------------------------------------------

#[tokio::test]
async fn e2e_per_bookmark_deselection_repeat_and_repreview_with_zero_file_bytes() {
    let source = PeerNode::new("per-bm-src");
    let receiver = PeerNode::new("per-bm-dst");

    let src_txt = copy_fixture_to(&source.files_dir, "sample.txt", "bms.txt");
    let dst_txt = copy_fixture_to(&receiver.files_dir, "sample.txt", "bms.txt");
    let src_doc = source.register(&src_txt);
    let _dst_doc = receiver.register(&dst_txt);

    {
        let mut db = source.db.lock().expect("lock");
        db.create_bookmark(&CreateBookmarkInput {
            document_id: src_doc.id.clone(),
            anchor: txt_anchor(10, 20, 0),
            label: Some("First Bookmark".into()),
            expected_file_hash: None,
        })
        .expect("bm 0");
        db.create_bookmark(&CreateBookmarkInput {
            document_id: src_doc.id.clone(),
            anchor: txt_anchor(40, 55, 2),
            label: Some("Second Bookmark".into()),
            expected_file_hash: None,
        })
        .expect("bm 1");
    }

    let server = RunningSource::start(
        Arc::clone(&source.db),
        SharePermissions {
            positions: false,
            bookmarks: true,
        },
        vec![SnapshotBook {
            document_id: src_doc.id.clone(),
            snapshot_file_hash: src_doc.file_hash.clone(),
        }],
        None,
    );
    let paired = server.pair_receiver().await;
    let cancel = CancelToken::never();
    let catalog = paired.catalog(&cancel).await.expect("catalog");

    let mut plan = plan_import(
        &paired,
        &receiver.db,
        &catalog.books,
        &OrchestratorConfig::default(),
        &cancel,
        |_| {},
    )
    .await
    .expect("plan");

    let bm_summary = &plan.summary().books[0].bookmarks;
    assert_eq!(bm_summary.new_count, 2);
    assert_eq!(bm_summary.entries.len(), 2);
    let idx0 = bm_summary.entries[0].index;
    let idx1 = bm_summary.entries[1].index;
    let label0 = bm_summary.entries[0].label.clone().expect("label0");

    // Deselect idx1: only idx0 should be imported.
    let select_only_first = vec![BookImportDecision {
        book_id: src_doc.file_hash.clone(),
        import_file: false,
        restore_to_recent: false,
        import_position: false,
        import_bookmarks: true,
        selected_bookmark_indices: Some(vec![idx0]),
        override_position_conflict: false,
    }];

    let run1 = execute_import(
        &paired,
        &receiver.db,
        &receiver.library,
        &mut plan,
        &select_only_first,
        &OrchestratorConfig::default(),
        &cancel,
        |_| {},
        |_| {},
    )
    .await;
    assert_eq!(run1.books[0].bookmarks, ComponentOutcome::Applied);
    assert_eq!(run1.books[0].bookmark_counts.inserted, 1);
    assert_eq!(run1.books[0].bookmark_counts.existing, 0);

    let bms_after_run1 = receiver
        .db
        .lock()
        .expect("lock")
        .list_bookmarks()
        .expect("bms");
    assert_eq!(bms_after_run1.len(), 1);
    assert_eq!(bms_after_run1[0].label, label0);

    // Repeating the same selection must not insert additional rows.
    let run2 = execute_import(
        &paired,
        &receiver.db,
        &receiver.library,
        &mut plan,
        &select_only_first,
        &OrchestratorConfig::default(),
        &cancel,
        |_| {},
        |_| {},
    )
    .await;
    assert_eq!(run2.books[0].bookmarks, ComponentOutcome::Applied);
    assert_eq!(run2.books[0].bookmark_counts.inserted, 0);
    assert_eq!(run2.books[0].bookmark_counts.existing, 1);
    assert_eq!(
        receiver
            .db
            .lock()
            .expect("lock")
            .list_bookmarks()
            .expect("bms")
            .len(),
        1
    );

    // Invalid out-of-plan index must be rejected cleanly without inserting.
    let invalid_selection = vec![BookImportDecision {
        book_id: src_doc.file_hash.clone(),
        import_file: false,
        restore_to_recent: false,
        import_position: false,
        import_bookmarks: true,
        selected_bookmark_indices: Some(vec![999]),
        override_position_conflict: false,
    }];
    let run_invalid = execute_import(
        &paired,
        &receiver.db,
        &receiver.library,
        &mut plan,
        &invalid_selection,
        &OrchestratorConfig::default(),
        &cancel,
        |_| {},
        |_| {},
    )
    .await;
    assert!(matches!(
        &run_invalid.books[0].bookmarks,
        ComponentOutcome::Failed { error } if error.code == "invalid_bookmark_selection"
    ));

    // Delete the imported bookmark locally and re-preview -> both indices are
    // selectable as New again.
    {
        let db = receiver.db.lock().expect("lock");
        db.delete_bookmark(&bms_after_run1[0].id)
            .expect("delete local bm");
    }
    let mut plan2 = plan_import(
        &paired,
        &receiver.db,
        &catalog.books,
        &OrchestratorConfig::default(),
        &cancel,
        |_| {},
    )
    .await
    .expect("re-plan");
    assert_eq!(plan2.summary().books[0].bookmarks.new_count, 2);

    let select_both = vec![BookImportDecision {
        book_id: src_doc.file_hash.clone(),
        import_file: false,
        restore_to_recent: false,
        import_position: false,
        import_bookmarks: true,
        selected_bookmark_indices: Some(vec![idx0, idx1]),
        override_position_conflict: false,
    }];
    let run3 = execute_import(
        &paired,
        &receiver.db,
        &receiver.library,
        &mut plan2,
        &select_both,
        &OrchestratorConfig::default(),
        &cancel,
        |_| {},
        |_| {},
    )
    .await;
    assert_eq!(run3.books[0].bookmarks, ComponentOutcome::Applied);
    assert_eq!(run3.books[0].bookmark_counts.inserted, 2);
    assert_eq!(
        receiver
            .db
            .lock()
            .expect("lock")
            .list_bookmarks()
            .expect("bms")
            .len(),
        2
    );

    assert_eq!(
        server.file_bytes_sent(),
        0,
        "per-bookmark sync on AlreadyPresent book must transfer 0 file bytes"
    );
}

// ---------------------------------------------------------------------------
// 20. #160 P2 regression (T-26): concurrent local registration before transfer
//     AND around publish preserves 1 DB row, original path, and leaves zero
//     orphan copies in managed library or staging directories.
// ---------------------------------------------------------------------------

#[tokio::test]
async fn e2e_t26_concurrent_local_registration_before_transfer_and_around_publish_leaves_no_orphans()
 {
    let source = PeerNode::new("t26-src");
    let src_txt = copy_fixture_to(&source.files_dir, "sample.txt", "t26-book.txt");
    let src_doc = source.register(&src_txt);

    let server = RunningSource::start(
        Arc::clone(&source.db),
        SharePermissions {
            positions: false,
            bookmarks: false,
        },
        vec![SnapshotBook {
            document_id: src_doc.id.clone(),
            snapshot_file_hash: src_doc.file_hash.clone(),
        }],
        None,
    );
    let paired = server.pair_receiver().await;
    let cancel = CancelToken::never();
    let catalog = paired.catalog(&cancel).await.expect("catalog");

    // --- Case A: local registration happens AFTER preview and BEFORE download ---
    {
        let receiver = PeerNode::new("t26-before-dl");
        let external_copy =
            copy_fixture_to(&receiver.files_dir, "sample.txt", "external-before.txt");
        let mut plan = plan_import(
            &paired,
            &receiver.db,
            &catalog.books,
            &OrchestratorConfig::default(),
            &cancel,
            |_| {},
        )
        .await
        .expect("plan A");
        assert_eq!(plan.summary().books[0].state, BookSyncState::New);

        let db_hook = Arc::clone(&receiver.db);
        let ext_for_hook = external_copy.clone();
        let hooks = ExecuteTestHooks {
            before_file_download: Some(Arc::new(move |_book_id| {
                db_hook
                    .lock()
                    .expect("lock")
                    .register_document(&ext_for_hook)
                    .expect("concurrent local register before download");
            })),
            ..ExecuteTestHooks::default()
        };

        let decisions = plan.default_decisions();
        let report = execute_import_with_test_hooks(
            &paired,
            &receiver.db,
            &receiver.library,
            &mut plan,
            &decisions,
            &OrchestratorConfig::default(),
            &cancel,
            &DefaultStageFactory,
            &hooks,
            |_| {},
            |_| {},
        )
        .await;

        assert!(matches!(
            report.books[0].file,
            ComponentOutcome::Skipped { .. }
        ));
        assert_eq!(
            server.file_bytes_sent(),
            0,
            "pre-transfer dedup must skip downloading when healthy local copy already exists"
        );
        let docs = receiver
            .db
            .lock()
            .expect("lock")
            .list_documents()
            .expect("docs");
        assert_eq!(docs.len(), 1);
        assert_eq!(
            std::fs::canonicalize(&docs[0].file_path).expect("canon doc"),
            std::fs::canonicalize(&external_copy).expect("canon ext")
        );
        assert_eq!(count_library_entries(&receiver.library), 0);
        assert_eq!(count_staging_entries(&receiver.library), 0);
    }

    // --- Case B: local registration races AFTER StagedFile::finish and BEFORE import_document ---
    {
        let receiver = PeerNode::new("t26-after-publish");
        let external_copy = copy_fixture_to(&receiver.files_dir, "sample.txt", "external-race.txt");
        let mut plan = plan_import(
            &paired,
            &receiver.db,
            &catalog.books,
            &OrchestratorConfig::default(),
            &cancel,
            |_| {},
        )
        .await
        .expect("plan B");
        assert_eq!(plan.summary().books[0].state, BookSyncState::New);

        let db_hook = Arc::clone(&receiver.db);
        let ext_for_hook = external_copy.clone();
        let hooks = ExecuteTestHooks {
            before_import_document: Some(Arc::new(move |_book_id, published_path| {
                // Confirm the staged file was published into library/ right before
                // the racing local registration wins.
                assert!(published_path.is_file());
                db_hook
                    .lock()
                    .expect("lock")
                    .register_document(&ext_for_hook)
                    .expect("concurrent local register after publish");
            })),
            ..ExecuteTestHooks::default()
        };

        let decisions = plan.default_decisions();
        let report = execute_import_with_test_hooks(
            &paired,
            &receiver.db,
            &receiver.library,
            &mut plan,
            &decisions,
            &OrchestratorConfig::default(),
            &cancel,
            &DefaultStageFactory,
            &hooks,
            |_| {},
            |_| {},
        )
        .await;

        assert!(
            matches!(report.books[0].file, ComponentOutcome::Skipped { .. }),
            "T-26: AlreadyPresent race outcome must report Skipped, not Applied"
        );
        let docs = receiver
            .db
            .lock()
            .expect("lock")
            .list_documents()
            .expect("docs");
        assert_eq!(docs.len(), 1);
        assert_eq!(
            std::fs::canonicalize(&docs[0].file_path).expect("canon doc"),
            std::fs::canonicalize(&external_copy).expect("canon ext"),
            "original external path must be preserved"
        );
        assert_eq!(
            count_library_entries(&receiver.library),
            0,
            "newly created redundant managed copy must be cleaned up"
        );
        assert_eq!(count_staging_entries(&receiver.library), 0);
    }
}

// ---------------------------------------------------------------------------
// 21. P1 regression: post-publish `AlreadyPresent` must verify actual on-disk
//     content of the winning local copy outside Mutex<Database>; if modified,
//     return LocalFileChanged, block position & bookmarks, and never overwrite
//     the local file.
// ---------------------------------------------------------------------------

#[tokio::test]
async fn e2e_post_publish_already_present_modified_on_disk_blocks_metadata_and_preserves_local_file()
 {
    let source = PeerNode::new("post-pub-mod-src");
    let receiver = PeerNode::new("post-pub-mod-dst");

    let src_txt = copy_fixture_to(&source.files_dir, "sample.txt", "post-pub-book.txt");
    let src_doc = source.register(&src_txt);

    {
        let mut db = source.db.lock().expect("lock");
        db.update_document_cursor(&src_doc.id, &txt_anchor(20, 40, 1), Some(0.85))
            .expect("remote cursor");
        db.create_bookmark(&CreateBookmarkInput {
            document_id: src_doc.id.clone(),
            anchor: txt_anchor(30, 45, 2),
            label: Some("Remote Bookmark".into()),
            expected_file_hash: None,
        })
        .expect("remote bookmark");
    }

    let server = RunningSource::start(
        Arc::clone(&source.db),
        SharePermissions {
            positions: true,
            bookmarks: true,
        },
        vec![SnapshotBook {
            document_id: src_doc.id.clone(),
            snapshot_file_hash: src_doc.file_hash.clone(),
        }],
        None,
    );
    let paired = server.pair_receiver().await;
    let cancel = CancelToken::never();
    let catalog = paired.catalog(&cancel).await.expect("catalog");

    let mut plan = plan_import(
        &paired,
        &receiver.db,
        &catalog.books,
        &OrchestratorConfig::default(),
        &cancel,
        |_| {},
    )
    .await
    .expect("plan");
    assert_eq!(plan.summary().books[0].state, BookSyncState::New);

    let external_copy = copy_fixture_to(&receiver.files_dir, "sample.txt", "external-mod.txt");
    let modified_contents = b"USER EDITED LOCAL COPY AFTER REGISTRATION\n";

    let db_hook = Arc::clone(&receiver.db);
    let ext_for_hook = external_copy.clone();
    let hooks = ExecuteTestHooks {
        before_import_document: Some(Arc::new(move |_book_id, _published_path| {
            // Register identical-hash external copy, then immediately mutate it
            // on disk so DB hash still matches while disk content diverges.
            db_hook
                .lock()
                .expect("lock")
                .register_document(&ext_for_hook)
                .expect("register external copy");
            std::fs::write(&ext_for_hook, modified_contents).expect("modify external copy on disk");
        })),
        ..ExecuteTestHooks::default()
    };

    let decisions = vec![BookImportDecision {
        book_id: src_doc.file_hash.clone(),
        import_file: true,
        restore_to_recent: false,
        import_position: true,
        import_bookmarks: true,
        selected_bookmark_indices: None,
        override_position_conflict: false,
    }];

    let report = execute_import_with_test_hooks(
        &paired,
        &receiver.db,
        &receiver.library,
        &mut plan,
        &decisions,
        &OrchestratorConfig::default(),
        &cancel,
        &DefaultStageFactory,
        &hooks,
        |_| {},
        |_| {},
    )
    .await;

    let res = &report.books[0];
    assert_eq!(res.state, BookSyncState::LocalFileChanged);
    assert!(matches!(
        &res.file,
        ComponentOutcome::Failed { error } if error.code == "lan_local_file_changed"
    ));
    assert!(matches!(res.position, ComponentOutcome::Blocked { .. }));
    assert!(matches!(res.bookmarks, ComponentOutcome::Blocked { .. }));

    {
        let db = receiver.db.lock().expect("lock");
        let docs = db.list_documents().expect("docs");
        assert_eq!(docs.len(), 1);
        assert_eq!(
            docs[0].last_progress, None,
            "remote position must not be written to a modified local copy"
        );
        assert!(
            db.list_bookmarks().expect("bms").is_empty(),
            "remote bookmarks must not be written to a modified local copy"
        );
    }

    assert_eq!(
        std::fs::read(&external_copy).expect("read external copy"),
        modified_contents,
        "local modified file must never be overwritten"
    );
    assert_eq!(count_library_entries(&receiver.library), 0);
    assert_eq!(count_staging_entries(&receiver.library), 0);
}

// ---------------------------------------------------------------------------
// 22. P1 regression: two interleaved imports sharing a managed library target
//     must coordinate via the cross-process publish lease so importer A cannot
//     delete a file reused in-flight by importer B, and `import_document` must
//     reject missing/invalidated published paths.
// ---------------------------------------------------------------------------

#[tokio::test]
async fn e2e_interleaved_two_imports_protect_reused_managed_file_and_reject_missing_target() {
    let source = PeerNode::new("interleave-src");
    let receiver = PeerNode::new("interleave-dst");

    let src_txt = copy_fixture_to(&source.files_dir, "sample.txt", "shared-book.txt");
    let expected_bytes = std::fs::read(&src_txt).expect("read fixture bytes");
    let src_doc = source.register(&src_txt);

    let server = RunningSource::start(
        Arc::clone(&source.db),
        SharePermissions {
            positions: false,
            bookmarks: false,
        },
        vec![SnapshotBook {
            document_id: src_doc.id.clone(),
            snapshot_file_hash: src_doc.file_hash.clone(),
        }],
        None,
    );
    let paired = server.pair_receiver().await;
    let cancel = CancelToken::never();
    let catalog = paired.catalog(&cancel).await.expect("catalog");

    let mut plan_a = plan_import(
        &paired,
        &receiver.db,
        &catalog.books,
        &OrchestratorConfig::default(),
        &cancel,
        |_| {},
    )
    .await
    .expect("plan A");

    let external_copy = copy_fixture_to(&receiver.files_dir, "sample.txt", "external-win.txt");

    // Hold importer B's in-flight `PublishedFile` lease across importer A's
    // commit and cleanup attempt.
    let published_b_slot: Arc<Mutex<Option<synapse_core::library::PublishedFile>>> =
        Arc::new(Mutex::new(None));
    let published_b_for_hook = Arc::clone(&published_b_slot);
    let library_for_b = ManagedLibrary::new(receiver._dir.path());
    let db_for_hook = Arc::clone(&receiver.db);
    let ext_for_hook = external_copy.clone();
    let bytes_for_b = expected_bytes.clone();
    let hash_for_b = src_doc.file_hash.clone();

    let hooks = ExecuteTestHooks {
        before_import_document: Some(Arc::new(move |_book_id, published_a_path| {
            // 1. Importer B finishes staging and reuses the exact managed path
            //    that importer A just published, acquiring its own shared lease.
            let mut staged_b = library_for_b
                .begin_stage(
                    DocumentFormat::Txt,
                    "txt",
                    &hash_for_b,
                    bytes_for_b.len() as u64,
                )
                .expect("stage B");
            staged_b.write_chunk(&bytes_for_b).expect("write B");
            let published_b = staged_b.finish_published().expect("publish B");
            assert!(
                !published_b.created(),
                "importer B must reuse importer A's published managed file"
            );
            assert_eq!(published_b.path(), published_a_path);
            *published_b_for_hook.lock().expect("lock") = Some(published_b);

            // 2. External copy wins registration before importer A commits.
            db_for_hook
                .lock()
                .expect("lock")
                .register_document(&ext_for_hook)
                .expect("register external copy");
        })),
        ..ExecuteTestHooks::default()
    };

    let decisions_a = plan_a.default_decisions();
    let report_a = execute_import_with_test_hooks(
        &paired,
        &receiver.db,
        &receiver.library,
        &mut plan_a,
        &decisions_a,
        &OrchestratorConfig::default(),
        &cancel,
        &DefaultStageFactory,
        &hooks,
        |_| {},
        |_| {},
    )
    .await;

    // Importer A saw AlreadyPresent(external_copy) and preserved the external
    // path, AND could NOT delete the managed file because importer B holds an
    // active shared publish lease.
    assert!(matches!(
        report_a.books[0].file,
        ComponentOutcome::Skipped { .. }
    ));
    let published_b = published_b_slot
        .lock()
        .expect("lock")
        .take()
        .expect("importer B lease");
    assert!(
        published_b.path().is_file(),
        "in-flight reused managed file must NOT be deleted while importer B holds a lease"
    );
    assert_eq!(
        std::fs::read(&external_copy).expect("read external"),
        expected_bytes,
        "external file must remain intact"
    );

    // External copy now disappears; importer B commits and repairs the record
    // pointing to its protected, readable managed file.
    std::fs::remove_file(&external_copy).expect("remove external copy");
    let repaired = receiver
        .db
        .lock()
        .expect("lock")
        .import_document(
            published_b.path(),
            &src_doc.file_hash,
            "Shared Book",
            DocumentFormat::Txt,
        )
        .expect("importer B repair must succeed");
    assert!(matches!(repaired, ImportDocumentResult::Repaired(_)));
    let repaired_path = PathBuf::from(&repaired.document().file_path);
    assert!(
        repaired_path.is_file(),
        "committed repaired document must point to a readable file"
    );
    assert_eq!(
        std::fs::read(&repaired_path).expect("read repaired"),
        expected_bytes
    );
    drop(published_b);

    // Also verify `import_document` rejects a missing/invalidated published
    // path for both new creation and missing-file repair.
    let missing_target = receiver.library.library_dir().join("nonexistent.txt");
    let err_create = receiver
        .db
        .lock()
        .expect("lock")
        .import_document(
            &missing_target,
            &"f".repeat(64),
            "Missing New",
            DocumentFormat::Txt,
        )
        .expect_err("import_document must reject missing target on create");
    assert_eq!(err_create.code(), "io");

    std::fs::remove_file(&repaired_path).expect("remove repaired file");
    let err_repair = receiver
        .db
        .lock()
        .expect("lock")
        .import_document(
            &missing_target,
            &src_doc.file_hash,
            "Missing Repair",
            DocumentFormat::Txt,
        )
        .expect_err("import_document must reject missing target on repair");
    assert_eq!(err_repair.code(), "io");
}

// ---------------------------------------------------------------------------
// 23. P1 regression: two independent SQLite connections on the same DB
//     coordinating `PublishedFile::cleanup_if_unreferenced` vs normal
//     `Database::register_document` must NEVER leave a dangling DB path:
//     - If cleanup wins exclusive lock, concurrent `register_document` blocks
//       until unlink completes and then returns an error with 0 dangling rows.
//     - If registration is in-flight, cleanup backs off and the registered
//       file remains readable on disk.
// ---------------------------------------------------------------------------

#[test]
fn e2e_cleanup_and_second_connection_register_coordinate_without_dangling_paths() {
    let dir = TempDir::new("two-conn-coord");
    let db_path = dir.path().join("synapse.sqlite");
    let conn_a = Database::open(&db_path).expect("open conn A");
    let conn_b = Database::open(&db_path).expect("open conn B");
    let library = ManagedLibrary::new(dir.path());

    let payload = b"Two-connection coordination test payload for managed library.\n";
    let hash = sha256_hex(payload);

    // --- Order 1: cleanup acquires exclusive lock first; conn_b tries to
    //     register the same path between reference check and unlink ---
    let mut staged1 = library
        .begin_stage(DocumentFormat::Txt, "txt", &hash, payload.len() as u64)
        .expect("stage 1");
    staged1.write_chunk(payload).expect("write 1");
    let published1 = staged1.finish_published().expect("publish 1");
    let path1 = published1.path().to_path_buf();
    assert!(path1.is_file());

    let (started_tx, started_rx) = std::sync::mpsc::channel();
    let db_path_for_b = db_path.clone();
    let path1_for_b = path1.clone();
    let b_handle_slot: Mutex<Option<std::thread::JoinHandle<synapse_core::CoreResult<Document>>>> =
        Mutex::new(None);

    let removed = published1.cleanup_if_unreferenced(|checked_path| {
        // Confirm conn_a sees no DB reference.
        assert!(conn_a.list_documents().expect("list A").is_empty());

        // Spawn conn_b attempting to register `checked_path` right between A's
        // reference check and A's `remove_file`. Because `register_document`
        // acquires `.library-publish.lock` shared, it MUST block until A
        // finishes unlinking and drops the exclusive lock.
        let p = path1_for_b.clone();
        let db_p = db_path_for_b.clone();
        let handle = std::thread::spawn(move || {
            let conn_b_thread = Database::open(&db_p).expect("open conn B thread");
            let _ = started_tx.send(());
            conn_b_thread.register_document(&p)
        });
        *b_handle_slot.lock().expect("lock") = Some(handle);
        started_rx.recv().expect("thread B started");
        // Give thread B time to reach the shared lock before A unlinks.
        std::thread::sleep(Duration::from_millis(50));
        assert_eq!(checked_path, path1.as_path());
        false
    });

    assert!(removed, "cleanup must remove unreferenced file");
    assert!(!path1.exists(), "cleaned file must no longer exist on disk");

    let reg_res = b_handle_slot
        .lock()
        .expect("lock")
        .take()
        .expect("handle")
        .join()
        .expect("join B");
    assert!(
        reg_res.is_err(),
        "register_document after cleanup must fail rather than creating a dangling row"
    );
    assert!(
        conn_b.list_documents().expect("list B").is_empty(),
        "DB must contain zero dangling document rows"
    );

    // --- Order 2: conn_b is registering in-flight (holds shared lock) while
    //     cleanup attempts to delete -> cleanup backs off, registration
    //     succeeds, and the file stays readable on disk ---
    let mut staged2 = library
        .begin_stage(DocumentFormat::Txt, "txt", &hash, payload.len() as u64)
        .expect("stage 2");
    staged2.write_chunk(payload).expect("write 2");
    let published2 = staged2.finish_published().expect("publish 2");
    let path2 = published2.path().to_path_buf();

    let b_lease = library
        .acquire_publish_shared_lock()
        .expect("acquire shared lease for B");
    let removed2 = published2.cleanup_if_unreferenced(|_| false);
    assert!(
        !removed2,
        "cleanup must NOT delete while another connection holds a shared publish lease"
    );
    assert!(path2.is_file(), "file must remain intact on disk");
    drop(b_lease);

    let registered = conn_b
        .register_document(&path2)
        .expect("conn_b register must succeed");
    assert_eq!(
        std::fs::canonicalize(&registered.file_path).expect("canon"),
        std::fs::canonicalize(&path2).expect("canon")
    );
    assert_eq!(
        std::fs::read(&registered.file_path).expect("read registered"),
        payload,
        "registered managed file must remain readable"
    );
}

// ---------------------------------------------------------------------------
// 24. P2 regression: concurrent missing `.md` / `.markdown` record appearing
//     after a `.txt` source book is published must be repaired with its
//     original `.md` / `.markdown` extension, preserving document ID and all
//     study data (bookmarks, annotations/cards).
// ---------------------------------------------------------------------------

#[tokio::test]
async fn e2e_concurrent_missing_markdown_records_preserve_md_and_markdown_extensions() {
    for ext in ["md", "markdown"] {
        let source = PeerNode::new(&format!("conc-md-src-{ext}"));
        let receiver = PeerNode::new(&format!("conc-md-dst-{ext}"));

        // Source stores the book with `.txt` extension under `format: "txt"`.
        let src_txt = copy_fixture_to(&source.files_dir, "sample.txt", "notes.txt");
        let expected_bytes = std::fs::read(&src_txt).expect("read bytes");
        let src_doc = source.register(&src_txt);

        let server = RunningSource::start(
            Arc::clone(&source.db),
            SharePermissions {
                positions: false,
                bookmarks: false,
            },
            vec![SnapshotBook {
                document_id: src_doc.id.clone(),
                snapshot_file_hash: src_doc.file_hash.clone(),
            }],
            None,
        );
        let paired = server.pair_receiver().await;
        let cancel = CancelToken::never();
        let catalog = paired.catalog(&cancel).await.expect("catalog");

        // Receiver has empty DB at preview time, so executor downloads and
        // publishes `<library>/<sha256>.txt`.
        let mut plan = plan_import(
            &paired,
            &receiver.db,
            &catalog.books,
            &OrchestratorConfig::default(),
            &cancel,
            |_| {},
        )
        .await
        .expect("plan");
        assert_eq!(plan.summary().books[0].state, BookSyncState::New);

        let original_id_slot: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
        let original_id_for_hook = Arc::clone(&original_id_slot);
        let db_for_hook = Arc::clone(&receiver.db);
        let md_path = receiver.files_dir.join(format!("study-guide.{ext}"));
        let bytes_for_hook = expected_bytes.clone();

        let hooks = ExecuteTestHooks {
            before_import_document: Some(Arc::new(move |_book_id, published_txt_path| {
                // Confirm executor initially published `.txt`.
                assert_eq!(
                    published_txt_path.extension().and_then(|s| s.to_str()),
                    Some("txt")
                );

                // Concurrently create a local `.md`/`.markdown` record with
                // study data (bookmark + excerpt card), then remove its file
                // on disk so it becomes a missing Markdown record right before
                // `import_document` runs.
                std::fs::write(&md_path, &bytes_for_hook).expect("write md copy");
                let mut db = db_for_hook.lock().expect("lock");
                let md_doc = db.register_document(&md_path).expect("register md");
                let nb = db.create_notebook("MD Notes").expect("notebook");
                db.create_bookmark(&CreateBookmarkInput {
                    document_id: md_doc.id.clone(),
                    anchor: txt_anchor(0, 10, 0),
                    label: Some("Keep MD Bookmark".into()),
                    expected_file_hash: None,
                })
                .expect("bookmark");
                db.create_excerpt(&CreateExcerptInput {
                    notebook_id: nb.id,
                    document_id: md_doc.id.clone(),
                    anchor: txt_anchor(0, 15, 0),
                    excerpt_text: Some("Keep MD Excerpt".into()),
                    excerpt_image_png: None,
                    color: "#fde68a".into(),
                    pos_x: 0.0,
                    pos_y: 0.0,
                    parent_node_id: None,
                    location_label: None,
                    expected_file_hash: None,
                })
                .expect("excerpt");
                std::fs::remove_file(&md_path).expect("delete md to make it missing");
                *original_id_for_hook.lock().expect("lock") = Some(md_doc.id);
            })),
            ..ExecuteTestHooks::default()
        };

        let decisions = plan.default_decisions();
        let report = execute_import_with_test_hooks(
            &paired,
            &receiver.db,
            &receiver.library,
            &mut plan,
            &decisions,
            &OrchestratorConfig::default(),
            &cancel,
            &DefaultStageFactory,
            &hooks,
            |_| {},
            |_| {},
        )
        .await;

        assert_eq!(
            report.books[0].file,
            ComponentOutcome::Applied,
            "missing .{ext} record must be repaired cleanly"
        );
        let original_id = original_id_slot
            .lock()
            .expect("lock")
            .take()
            .expect("original id");
        assert_eq!(
            report.books[0].document_id.as_deref(),
            Some(original_id.as_str()),
            "repaired .{ext} record must preserve original document ID"
        );

        let db = receiver.db.lock().expect("lock");
        let docs = db.list_documents().expect("docs");
        assert_eq!(docs.len(), 1);
        assert_eq!(docs[0].id, original_id);
        assert_eq!(
            Path::new(&docs[0].file_path)
                .extension()
                .and_then(|s| s.to_str()),
            Some(ext),
            "repaired path must preserve .{ext} extension for Markdown detection"
        );
        assert_eq!(
            std::fs::read(&docs[0].file_path).expect("read repaired"),
            expected_bytes
        );
        assert_eq!(db.list_bookmarks().expect("bms").len(), 1);
        let nbs = db.list_notebooks().expect("nbs");
        let graph = db.load_notebook_graph(&nbs[0].id).expect("graph");
        assert_eq!(graph.cards.len(), 1);

        // Unused `.txt` copy must have been cleaned up, leaving only `.<ext>`.
        assert_eq!(count_library_entries(&receiver.library), 1);
        assert_eq!(count_staging_entries(&receiver.library), 0);
    }
}

// ---------------------------------------------------------------------------
// 25. P2 regression: cancelling BEFORE or DURING concurrent Markdown
//     extension republish must abort cleanly with `file = Cancelled` and
//     `report.cancelled = true`, remove unfinished `.part` files and unused
//     published copies, preserve the original missing `.md` record untouched,
//     and keep already-committed books in the batch intact (#148).
// ---------------------------------------------------------------------------

#[tokio::test]
async fn e2e_cancel_before_and_during_markdown_republish_preserves_committed_and_missing_records() {
    for cancel_during_copy in [false, true] {
        let mode = if cancel_during_copy {
            "mid-copy"
        } else {
            "before-copy"
        };
        let source = PeerNode::new(&format!("repub-cancel-src-{mode}"));
        let receiver = PeerNode::new(&format!("repub-cancel-dst-{mode}"));

        let src_pdf = copy_fixture_to(&source.files_dir, "sample.pdf", "book1.pdf");
        let src_txt = copy_fixture_to(&source.files_dir, "sample.txt", "book2.txt");
        let txt_bytes = std::fs::read(&src_txt).expect("read txt");
        let pdf_doc = source.register(&src_pdf);
        let txt_doc = source.register(&src_txt);

        let server = RunningSource::start(
            Arc::clone(&source.db),
            SharePermissions {
                positions: false,
                bookmarks: false,
            },
            vec![
                SnapshotBook {
                    document_id: pdf_doc.id.clone(),
                    snapshot_file_hash: pdf_doc.file_hash.clone(),
                },
                SnapshotBook {
                    document_id: txt_doc.id.clone(),
                    snapshot_file_hash: txt_doc.file_hash.clone(),
                },
            ],
            None,
        );
        let paired = server.pair_receiver().await;
        let plan_cancel = CancelToken::never();
        let catalog = paired.catalog(&plan_cancel).await.expect("catalog");

        // Order explicitly: Book 1 (PDF) commits first, Book 2 (TXT -> concurrent
        // missing .md) triggers cancellation in the republish path.
        let ordered_books = vec![
            catalog
                .books
                .iter()
                .find(|b| b.id == pdf_doc.file_hash)
                .expect("pdf in catalog")
                .clone(),
            catalog
                .books
                .iter()
                .find(|b| b.id == txt_doc.file_hash)
                .expect("txt in catalog")
                .clone(),
        ];

        let mut plan = plan_import(
            &paired,
            &receiver.db,
            &ordered_books,
            &OrchestratorConfig::default(),
            &plan_cancel,
            |_| {},
        )
        .await
        .expect("plan");

        let (cancel_handle, cancel_token) = CancelHandle::new();
        let missing_md_path = receiver.files_dir.join("concurrent-missing.md");
        let missing_md_id_slot: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));

        let txt_hash = txt_doc.file_hash.clone();
        let db_for_hook = Arc::clone(&receiver.db);
        let md_path_for_hook = missing_md_path.clone();
        let bytes_for_hook = txt_bytes.clone();
        let id_slot_for_hook = Arc::clone(&missing_md_id_slot);
        let cancel_before_copy = cancel_handle.clone();

        let on_republish_chunk = if cancel_during_copy {
            let cancel_mid_copy = cancel_handle.clone();
            let txt_hash_mid = txt_doc.file_hash.clone();
            Some(Arc::new(move |book_hash: &str, copied: u64| {
                if book_hash == txt_hash_mid && copied > 0 {
                    cancel_mid_copy.cancel();
                }
            }) as crate::orchestrator::OnRepublishChunkHook)
        } else {
            None
        };

        let hooks = ExecuteTestHooks {
            before_import_document: Some(Arc::new(move |book_id, _published_path| {
                if book_id != txt_hash {
                    return;
                }
                // Create a missing `.md` record right before Book 2's commit.
                std::fs::write(&md_path_for_hook, &bytes_for_hook).expect("write md");
                let md_doc = db_for_hook
                    .lock()
                    .expect("lock")
                    .register_document(&md_path_for_hook)
                    .expect("register md");
                std::fs::remove_file(&md_path_for_hook).expect("delete md");
                *id_slot_for_hook.lock().expect("lock") = Some(md_doc.id);

                if !cancel_during_copy {
                    cancel_before_copy.cancel();
                }
            })),
            on_republish_chunk,
            republish_chunk_size: Some(256),
            ..ExecuteTestHooks::default()
        };

        let decisions = plan.default_decisions();
        let report = execute_import_with_test_hooks(
            &paired,
            &receiver.db,
            &receiver.library,
            &mut plan,
            &decisions,
            &OrchestratorConfig::default(),
            &cancel_token,
            &DefaultStageFactory,
            &hooks,
            |_| {},
            |_| {},
        )
        .await;

        assert!(
            report.cancelled,
            "batch must report cancelled=true in mode={mode}"
        );
        assert_eq!(report.books.len(), 2);
        assert_eq!(
            report.books[0].file,
            ComponentOutcome::Applied,
            "already-committed Book 1 must remain Applied in mode={mode}"
        );
        assert_eq!(
            report.books[1].file,
            ComponentOutcome::Cancelled,
            "Book 2 must report Cancelled in mode={mode}"
        );

        let missing_md_id = missing_md_id_slot
            .lock()
            .expect("lock")
            .take()
            .expect("missing md id");

        {
            let db = receiver.db.lock().expect("lock");
            // Book 1 stayed committed with a readable managed PDF file.
            let committed_pdf = db
                .list_documents()
                .expect("docs")
                .into_iter()
                .find(|d| d.file_hash == pdf_doc.file_hash)
                .expect("Book 1 committed");
            assert!(Path::new(&committed_pdf.file_path).is_file());

            // Book 2's original missing `.md` record remained completely untouched.
            let untouched_md = db.get_document(&missing_md_id).expect("missing md record");
            assert_eq!(
                PathBuf::from(&untouched_md.file_path),
                missing_md_path,
                "original missing .md record path must remain untouched in mode={mode}"
            );
            assert!(!Path::new(&untouched_md.file_path).exists());
        }

        // Only Book 1's managed PDF remains in `library/`; zero `.part` files remain.
        assert_eq!(
            count_library_entries(&receiver.library),
            1,
            "unused .txt/.md copies for cancelled Book 2 must be cleaned up in mode={mode}"
        );
        assert_eq!(
            count_staging_entries(&receiver.library),
            0,
            "unfinished .part staging files must be removed in mode={mode}"
        );
    }
}

// ---------------------------------------------------------------------------
// 26. P2 regression: cancelling AFTER `.md` republish completes and WHILE
//     waiting on `Mutex<Database>` must NOT commit the repair, and must
//     release BOTH `.txt` and `.md` shared publish leases before cleanup so
//     neither `.txt` nor `.md` is left behind in `library/`.
// ---------------------------------------------------------------------------

#[tokio::test]
async fn e2e_cancel_while_waiting_for_db_lock_after_republish_cleans_both_copies_and_skips_commit()
{
    let source = PeerNode::new("repub-lock-cancel-src");
    let receiver = PeerNode::new("repub-lock-cancel-dst");

    let src_txt = copy_fixture_to(&source.files_dir, "sample.txt", "book.txt");
    let txt_bytes = std::fs::read(&src_txt).expect("read txt");
    let txt_doc = source.register(&src_txt);

    let server = RunningSource::start(
        Arc::clone(&source.db),
        SharePermissions {
            positions: false,
            bookmarks: false,
        },
        vec![SnapshotBook {
            document_id: txt_doc.id.clone(),
            snapshot_file_hash: txt_doc.file_hash.clone(),
        }],
        None,
    );
    let paired = server.pair_receiver().await;
    let plan_cancel = CancelToken::never();
    let catalog = paired.catalog(&plan_cancel).await.expect("catalog");

    let mut plan = plan_import(
        &paired,
        &receiver.db,
        &catalog.books,
        &OrchestratorConfig::default(),
        &plan_cancel,
        |_| {},
    )
    .await
    .expect("plan");

    let (cancel_handle, cancel_token) = CancelHandle::new();
    let missing_md_path = receiver.files_dir.join("locked-missing.md");
    let missing_md_id_slot: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));

    let db_for_before = Arc::clone(&receiver.db);
    let md_path_for_before = missing_md_path.clone();
    let bytes_for_before = txt_bytes.clone();
    let id_slot_for_before = Arc::clone(&missing_md_id_slot);

    let db_for_lock_race = Arc::clone(&receiver.db);
    let lib_for_lock_race = receiver.library.clone();
    let cancel_for_lock_race = cancel_handle.clone();

    let hooks = ExecuteTestHooks {
        before_import_document: Some(Arc::new(move |_book_id, _published_txt| {
            std::fs::write(&md_path_for_before, &bytes_for_before).expect("write md");
            let md_doc = db_for_before
                .lock()
                .expect("lock")
                .register_document(&md_path_for_before)
                .expect("register md");
            std::fs::remove_file(&md_path_for_before).expect("delete md");
            *id_slot_for_before.lock().expect("lock") = Some(md_doc.id);
        })),
        after_republish_before_lock: Some(Arc::new(move |_book_id, republished_md_path| {
            // Confirm BOTH `.txt` and republished `.md` exist right before
            // the commit thread attempts to acquire `Mutex<Database>`.
            assert!(republished_md_path.is_file());
            assert_eq!(
                republished_md_path.extension().and_then(|s| s.to_str()),
                Some("md")
            );
            assert_eq!(count_library_entries(&lib_for_lock_race), 2);

            // Hold `Mutex<Database>` on a background thread BEFORE returning
            // from this hook so the commit thread blocks on `db_clone.lock()`,
            // then trigger cancellation while the commit thread is blocked
            // waiting for the lock.
            let (locked_tx, locked_rx) = std::sync::mpsc::channel();
            let db_holder = Arc::clone(&db_for_lock_race);
            let cancel_holder = cancel_for_lock_race.clone();
            std::thread::spawn(move || {
                let _guard = db_holder.lock().expect("lock holder");
                let _ = locked_tx.send(());
                std::thread::sleep(Duration::from_millis(50));
                cancel_holder.cancel();
                std::thread::sleep(Duration::from_millis(20));
            });
            locked_rx.recv().expect("holder acquired DB lock");
        })),
        ..ExecuteTestHooks::default()
    };

    let decisions = plan.default_decisions();
    let report = execute_import_with_test_hooks(
        &paired,
        &receiver.db,
        &receiver.library,
        &mut plan,
        &decisions,
        &OrchestratorConfig::default(),
        &cancel_token,
        &DefaultStageFactory,
        &hooks,
        |_| {},
        |_| {},
    )
    .await;

    assert!(report.cancelled);
    assert_eq!(report.books.len(), 1);
    assert_eq!(report.books[0].file, ComponentOutcome::Cancelled);

    let missing_md_id = missing_md_id_slot
        .lock()
        .expect("lock")
        .take()
        .expect("missing md id");
    {
        let db = receiver.db.lock().expect("lock");
        let untouched = db.get_document(&missing_md_id).expect("missing md");
        assert_eq!(
            PathBuf::from(&untouched.file_path),
            missing_md_path,
            "missing .md record must not be modified when cancelled while waiting on DB lock"
        );
        assert!(!Path::new(&untouched.file_path).exists());
    }

    assert_eq!(
        count_library_entries(&receiver.library),
        0,
        "BOTH .txt and republished .md copies must be cleaned up when cancelled after republish"
    );
    assert_eq!(count_staging_entries(&receiver.library), 0);
}

#[tokio::test]
async fn e2e_hidden_managed_book_restores_via_lan_reimport_225() {
    let source = PeerNode::new("source-hidden-225");
    let receiver = PeerNode::new("receiver-hidden-225");

    let file = source.files_dir.join("synced-novel.txt");
    std::fs::write(&file, b"Chapter 1\nHello managed library\n").expect("write file");
    let src_doc = source.register(&file);
    let anchor = AnchorLocation::Txt {
        start_byte_offset: 0,
        end_byte_offset: 9,
        line_index: 0,
    };
    {
        let mut db = source.db.lock().expect("lock");
        db.update_document_cursor(&src_doc.id, &anchor, Some(0.35))
            .expect("cursor");
        db.create_bookmark(&CreateBookmarkInput {
            document_id: src_doc.id.clone(),
            anchor: anchor.clone(),
            label: Some("Opening".to_owned()),
            expected_file_hash: None,
        })
        .expect("bookmark");
    }

    let server = RunningSource::start(
        Arc::clone(&source.db),
        SharePermissions {
            positions: true,
            bookmarks: true,
        },
        vec![SnapshotBook {
            document_id: src_doc.id.clone(),
            snapshot_file_hash: src_doc.file_hash.clone(),
        }],
        None,
    );
    let client =
        LanClient::from_addr_for_tests(server.addr, LanClientConfig::default()).expect("client");
    let paired = client
        .pair(&server.code, &CancelToken::never())
        .await
        .expect("pair");

    // 1. Initial LAN import creates a managed-library copy with matching position and bookmark.
    let catalog = paired
        .catalog(&CancelToken::never())
        .await
        .expect("catalog");
    let mut initial_plan = plan_import(
        &paired,
        &receiver.db,
        &catalog.books,
        &OrchestratorConfig::default(),
        &CancelToken::never(),
        |_| {},
    )
    .await
    .expect("initial plan");
    let initial_decisions = initial_plan.default_decisions();
    let initial_report = execute_import(
        &paired,
        &receiver.db,
        &receiver.library,
        &mut initial_plan,
        &initial_decisions,
        &OrchestratorConfig::default(),
        &CancelToken::never(),
        |_| {},
        |_| {},
    )
    .await;
    let receiver_doc_id = initial_report.books[0]
        .document_id
        .clone()
        .expect("receiver document id");

    // 2. Reader removes the synced book from Recent.
    {
        let db = receiver.db.lock().expect("lock");
        let hidden = db
            .hide_document_from_recent(&receiver_doc_id)
            .expect("hide");
        assert!(hidden.is_managed_copy);
        assert!(hidden.hidden_from_recent_at.is_some());
    }

    // 3. Re-classifying reports AlreadyPresent + local_hidden_from_recent = true.
    let classified = classify_catalog(&receiver.db, &catalog.books, &ImportLimits::default())
        .await
        .expect("classify");
    assert_eq!(classified.len(), 1);
    assert_eq!(classified[0].state, BookSyncState::AlreadyPresent);
    assert!(classified[0].eligible);
    assert!(classified[0].local_hidden_from_recent);

    // 4. Planning sees position & bookmarks already match, yet default_decisions sets restore_to_recent.
    let mut restore_plan = plan_import(
        &paired,
        &receiver.db,
        &catalog.books,
        &OrchestratorConfig::default(),
        &CancelToken::never(),
        |_| {},
    )
    .await
    .expect("restore plan");
    let summary = restore_plan
        .book_summary(&src_doc.file_hash)
        .expect("summary");
    assert_eq!(summary.state, BookSyncState::AlreadyPresent);
    assert!(summary.local_hidden_from_recent);
    assert!(!summary.position.differs);
    assert_eq!(summary.bookmarks.new_count, 0);

    let restore_decisions = restore_plan.default_decisions();
    assert_eq!(restore_decisions.len(), 1);
    assert!(!restore_decisions[0].import_file);
    assert!(restore_decisions[0].restore_to_recent);
    assert!(!restore_decisions[0].import_position);
    assert!(!restore_decisions[0].import_bookmarks);

    // 5. Executing restore_decisions transfers 0 file bytes, clears hidden_from_recent_at, and commits.
    let bytes_before_restore = server.file_bytes_sent.load(Ordering::SeqCst);
    let mut commit_events = Vec::new();
    let restore_report = execute_import(
        &paired,
        &receiver.db,
        &receiver.library,
        &mut restore_plan,
        &restore_decisions,
        &OrchestratorConfig::default(),
        &CancelToken::never(),
        |event| commit_events.push(event),
        |_| {},
    )
    .await;
    assert_eq!(
        server.file_bytes_sent.load(Ordering::SeqCst),
        bytes_before_restore,
        "restoring a hidden AlreadyPresent book must transfer 0 file bytes"
    );
    assert_eq!(restore_report.books.len(), 1);
    assert!(restore_report.books[0].restored_to_recent);
    assert_eq!(
        restore_report.books[0].restore_to_recent,
        Some(ComponentOutcome::Applied)
    );
    assert!(matches!(
        restore_report.books[0].file,
        ComponentOutcome::Skipped { .. }
    ));
    assert_eq!(commit_events.len(), 1);
    assert!(commit_events[0].restored_to_recent);
    assert_eq!(commit_events[0].document.hidden_from_recent_at, None);
    {
        let db = receiver.db.lock().expect("lock");
        let restored_doc = db.get_document(&receiver_doc_id).expect("restored doc");
        assert_eq!(restored_doc.hidden_from_recent_at, None);
    }

    // 6. Deleting an annotated managed copy frees disk space, preserves highlights, and re-sync repairs + unhides.
    {
        let mut db = receiver.db.lock().expect("lock");
        let nb = db.create_notebook("Sync Notes").expect("notebook");
        db.create_excerpt(&synapse_core::domain::CreateExcerptInput {
            document_id: receiver_doc_id.clone(),
            notebook_id: nb.id,
            anchor: anchor.clone(),
            excerpt_text: Some("Chapter 1".to_owned()),
            excerpt_image_png: None,
            color: "#fde047".to_owned(),
            parent_node_id: None,
            pos_x: 0.0,
            pos_y: 0.0,
            location_label: None,
            expected_file_hash: None,
        })
        .expect("excerpt");
        let deleted = db
            .delete_managed_document_copy(&receiver_doc_id)
            .expect("delete managed copy");
        assert!(!deleted.document_deleted);
        assert!(deleted.file_deleted);
        assert_eq!(deleted.preserved_annotations, 1);
    }
    assert_eq!(count_library_entries(&receiver.library), 0);

    let after_delete = classify_catalog(&receiver.db, &catalog.books, &ImportLimits::default())
        .await
        .expect("classify after delete");
    assert_eq!(after_delete[0].state, BookSyncState::MissingFile);
    assert!(after_delete[0].local_hidden_from_recent);

    let mut repair_plan = plan_import(
        &paired,
        &receiver.db,
        &catalog.books,
        &OrchestratorConfig::default(),
        &CancelToken::never(),
        |_| {},
    )
    .await
    .expect("repair plan");
    let repair_decisions = repair_plan.default_decisions();
    assert!(repair_decisions[0].import_file);
    let repair_report = execute_import(
        &paired,
        &receiver.db,
        &receiver.library,
        &mut repair_plan,
        &repair_decisions,
        &OrchestratorConfig::default(),
        &CancelToken::never(),
        |_| {},
        |_| {},
    )
    .await;
    assert_eq!(repair_report.books[0].file, ComponentOutcome::Applied);
    assert!(repair_report.books[0].restored_to_recent);
    assert_eq!(count_library_entries(&receiver.library), 1);
    {
        let db = receiver.db.lock().expect("lock");
        let repaired_doc = db.get_document(&receiver_doc_id).expect("repaired doc");
        assert_eq!(repaired_doc.hidden_from_recent_at, None);
    }
}

#[tokio::test]
async fn e2e_restore_only_races_and_retryable_failure_225() {
    let source = PeerNode::new("source-restore-races-225");
    let receiver = PeerNode::new("receiver-restore-races-225");

    let write_and_seed = |name: &str, bytes: &[u8]| -> Document {
        let path = source.files_dir.join(name);
        std::fs::write(&path, bytes).expect("write source");
        source.register(&path)
    };

    let src_delete = write_and_seed("race-delete.txt", b"Book deleted before restore write\n");
    let src_ann_delete = write_and_seed(
        "race-ann-delete.txt",
        b"Annotated book file deleted before restore write\n",
    );
    let src_relink = write_and_seed("race-relink.txt", b"Book relinked before restore write\n");
    let src_retry = write_and_seed("race-retry.txt", b"Book hitting transient restore error\n");

    let all_src = [&src_delete, &src_ann_delete, &src_relink, &src_retry];
    let server = RunningSource::start(
        Arc::clone(&source.db),
        SharePermissions {
            positions: true,
            bookmarks: true,
        },
        all_src
            .iter()
            .map(|doc| SnapshotBook {
                document_id: doc.id.clone(),
                snapshot_file_hash: doc.file_hash.clone(),
            })
            .collect(),
        None,
    );
    let client =
        LanClient::from_addr_for_tests(server.addr, LanClientConfig::default()).expect("client");
    let paired = client
        .pair(&server.code, &CancelToken::never())
        .await
        .expect("pair");

    // Import all four books initially, add an annotation to `src_ann_delete`, then hide all four.
    let catalog = paired
        .catalog(&CancelToken::never())
        .await
        .expect("catalog");
    let mut init_plan = plan_import(
        &paired,
        &receiver.db,
        &catalog.books,
        &OrchestratorConfig::default(),
        &CancelToken::never(),
        |_| {},
    )
    .await
    .expect("init plan");
    let init_decisions = init_plan.default_decisions();
    let init_report = execute_import(
        &paired,
        &receiver.db,
        &receiver.library,
        &mut init_plan,
        &init_decisions,
        &OrchestratorConfig::default(),
        &CancelToken::never(),
        |_| {},
        |_| {},
    )
    .await;
    let doc_id_for = |hash: &str| -> String {
        init_report
            .books
            .iter()
            .find(|b| b.book_id == hash)
            .and_then(|b| b.document_id.clone())
            .expect("receiver doc id")
    };
    let rx_delete_id = doc_id_for(&src_delete.file_hash);
    let rx_ann_delete_id = doc_id_for(&src_ann_delete.file_hash);
    let rx_relink_id = doc_id_for(&src_relink.file_hash);
    let rx_retry_id = doc_id_for(&src_retry.file_hash);

    {
        let mut db = receiver.db.lock().expect("lock");
        let nb = db.create_notebook("Race Notes").expect("notebook");
        db.create_excerpt(&synapse_core::domain::CreateExcerptInput {
            document_id: rx_ann_delete_id.clone(),
            notebook_id: nb.id,
            anchor: AnchorLocation::Txt {
                start_byte_offset: 0,
                end_byte_offset: 9,
                line_index: 0,
            },
            excerpt_text: Some("Annotated".to_owned()),
            excerpt_image_png: None,
            color: "#fde047".to_owned(),
            parent_node_id: None,
            pos_x: 0.0,
            pos_y: 0.0,
            location_label: None,
            expected_file_hash: None,
        })
        .expect("excerpt");
        for id in [
            &rx_delete_id,
            &rx_ann_delete_id,
            &rx_relink_id,
            &rx_retry_id,
        ] {
            db.hide_document_from_recent(id).expect("hide");
        }
    }

    // Plan restore-only decisions for all four books.
    let mut plan = plan_import(
        &paired,
        &receiver.db,
        &catalog.books,
        &OrchestratorConfig::default(),
        &CancelToken::never(),
        |_| {},
    )
    .await
    .expect("restore plan");
    let decisions = plan.default_decisions();
    assert!(
        decisions
            .iter()
            .all(|d| !d.import_file && d.restore_to_recent)
    );

    let relink_replacement = receiver.files_dir.join("relinked-different.txt");
    std::fs::write(&relink_replacement, b"completely different file bytes\n").expect("write");

    let db_for_hook = Arc::clone(&receiver.db);
    let delete_hash = src_delete.file_hash.clone();
    let ann_delete_hash = src_ann_delete.file_hash.clone();
    let relink_hash = src_relink.file_hash.clone();
    let retry_hash = src_retry.file_hash.clone();
    let relink_path = relink_replacement.clone();

    let fail_once = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let fail_once_hook = Arc::clone(&fail_once);

    let hooks = ExecuteTestHooks {
        before_metadata_writes: Some(Arc::new(move |book_id, doc_id| {
            let mut db = db_for_hook.lock().expect("lock");
            if book_id == delete_hash {
                db.delete_managed_document_copy(doc_id)
                    .expect("concurrent delete unannotated");
            } else if book_id == ann_delete_hash {
                db.delete_managed_document_copy(doc_id)
                    .expect("concurrent delete annotated file");
            } else if book_id == relink_hash {
                db.relink_document(doc_id, &relink_path)
                    .expect("concurrent relink");
            }
        })),
        fail_restore_to_recent: Some(Arc::new(move |book_id| {
            if book_id == retry_hash && fail_once_hook.swap(false, Ordering::SeqCst) {
                Some(synapse_core::CoreError::Io(std::io::Error::other(
                    "transient sqlite write error",
                )))
            } else {
                None
            }
        })),
        ..ExecuteTestHooks::default()
    };

    let bytes_before = server.file_bytes_sent.load(Ordering::SeqCst);
    let report = execute_import_with_test_hooks(
        &paired,
        &receiver.db,
        &receiver.library,
        &mut plan,
        &decisions,
        &OrchestratorConfig::default(),
        &CancelToken::never(),
        &DefaultStageFactory,
        &hooks,
        |_| {},
        |_| {},
    )
    .await;
    assert_eq!(
        server.file_bytes_sent.load(Ordering::SeqCst),
        bytes_before,
        "restore-only execution must transfer 0 file bytes"
    );

    let res_for = |hash: &str| {
        report
            .books
            .iter()
            .find(|b| b.book_id == hash)
            .expect("book result")
    };

    // 1. Deleted unannotated book -> Blocked, document_id = None, state = New.
    let del_res = res_for(&src_delete.file_hash);
    assert!(!del_res.restored_to_recent);
    assert_eq!(del_res.document_id, None);
    assert_eq!(del_res.state, BookSyncState::New);
    assert!(matches!(
        del_res.restore_to_recent,
        Some(ComponentOutcome::Blocked { .. })
    ));

    // 2. Deleted annotated copy -> Blocked, state = MissingFile, remains hidden in DB!
    let ann_res = res_for(&src_ann_delete.file_hash);
    assert!(!ann_res.restored_to_recent);
    assert_eq!(ann_res.state, BookSyncState::MissingFile);
    assert!(matches!(
        ann_res.restore_to_recent,
        Some(ComponentOutcome::Blocked { .. })
    ));
    assert!(
        receiver
            .db
            .lock()
            .expect("lock")
            .get_document(&rx_ann_delete_id)
            .expect("annotated row kept")
            .hidden_from_recent_at
            .is_some(),
        "deleted annotated copy must NOT be unhid by stale restore-only import"
    );

    // 3. Relinked book -> Blocked, state = LocalFileChanged.
    let relink_res = res_for(&src_relink.file_hash);
    assert!(!relink_res.restored_to_recent);
    assert_eq!(relink_res.state, BookSyncState::LocalFileChanged);
    assert!(matches!(
        relink_res.restore_to_recent,
        Some(ComponentOutcome::Blocked { .. })
    ));

    // 4. Transient write failure -> Failed (retryable), and retrying succeeds with 0 file bytes.
    let retry_res = res_for(&src_retry.file_hash);
    assert!(!retry_res.restored_to_recent);
    assert!(matches!(
        retry_res.restore_to_recent,
        Some(ComponentOutcome::Failed { .. })
    ));

    let retry_decision = vec![BookImportDecision {
        book_id: src_retry.file_hash.clone(),
        import_file: false,
        restore_to_recent: true,
        import_position: false,
        import_bookmarks: false,
        selected_bookmark_indices: None,
        override_position_conflict: false,
    }];
    let retry_report = execute_import(
        &paired,
        &receiver.db,
        &receiver.library,
        &mut plan,
        &retry_decision,
        &OrchestratorConfig::default(),
        &CancelToken::never(),
        |_| {},
        |_| {},
    )
    .await;
    assert_eq!(
        server.file_bytes_sent.load(Ordering::SeqCst),
        bytes_before,
        "retrying restore-only must transfer 0 file bytes"
    );
    assert!(retry_report.books[0].restored_to_recent);
    assert_eq!(
        retry_report.books[0].restore_to_recent,
        Some(ComponentOutcome::Applied)
    );
    assert_eq!(
        receiver
            .db
            .lock()
            .expect("lock")
            .get_document(&rx_retry_id)
            .expect("retried doc")
            .hidden_from_recent_at,
        None
    );
}

#[tokio::test]
async fn e2e_metadata_writes_block_and_keep_hidden_when_copy_deleted_before_write_225() {
    use synapse_core::domain::{AnnotationStyle, CreateAnnotationInput};

    let source = PeerNode::new("source-metadata-races-225");
    let receiver = PeerNode::new("receiver-metadata-races-225");

    let remote_anchor = AnchorLocation::Txt {
        start_byte_offset: 0,
        end_byte_offset: 8,
        line_index: 0,
    };
    let remote_bm_anchor = AnchorLocation::Txt {
        start_byte_offset: 10,
        end_byte_offset: 18,
        line_index: 1,
    };
    let local_anchor = AnchorLocation::Txt {
        start_byte_offset: 0,
        end_byte_offset: 4,
        line_index: 0,
    };

    let write_and_seed = |name: &str, bytes: &[u8]| -> Document {
        let p = source.files_dir.join(name);
        std::fs::write(&p, bytes).expect("write source");
        let doc = source.register(&p);
        let mut guard = source.db.lock().expect("lock");
        guard
            .update_document_cursor(&doc.id, &remote_anchor, Some(0.8))
            .expect("set remote cursor");
        guard
            .create_bookmark(&CreateBookmarkInput {
                document_id: doc.id.clone(),
                anchor: remote_bm_anchor.clone(),
                label: Some("Remote chapter".to_owned()),
                expected_file_hash: None,
            })
            .expect("set remote bookmark");
        doc
    };

    let src_pos_only = write_and_seed("pos-only.txt", b"Line one\nLine two pos only\n");
    let src_bm_only = write_and_seed("bm-only.txt", b"Line one\nLine two bm only\n");
    let src_pos_restore = write_and_seed("pos-restore.txt", b"Line one\nLine two pos restore\n");
    let src_bm_restore = write_and_seed("bm-restore.txt", b"Line one\nLine two bm restore\n");
    let src_all = write_and_seed("all-three.txt", b"Line one\nLine two all three\n");

    let all_src = [
        &src_pos_only,
        &src_bm_only,
        &src_pos_restore,
        &src_bm_restore,
        &src_all,
    ];
    let server = RunningSource::start(
        Arc::clone(&source.db),
        SharePermissions {
            positions: true,
            bookmarks: true,
        },
        all_src
            .iter()
            .map(|doc| SnapshotBook {
                document_id: doc.id.clone(),
                snapshot_file_hash: doc.file_hash.clone(),
            })
            .collect(),
        None,
    );
    let client =
        LanClient::from_addr_for_tests(server.addr, LanClientConfig::default()).expect("client");
    let paired = client
        .pair(&server.code, &CancelToken::never())
        .await
        .expect("pair");
    let catalog = paired
        .catalog(&CancelToken::never())
        .await
        .expect("catalog");
    let book_ids: Vec<String> = all_src.iter().map(|d| d.file_hash.clone()).collect();

    // Initial import of files only (keeping local progress at 0.2 and 0 bookmarks), then
    // annotate and hide every book on the receiver so deleting each local copy preserves the row.
    let mut initial_plan = plan_import(
        &paired,
        &receiver.db,
        &catalog.books,
        &OrchestratorConfig::default(),
        &CancelToken::never(),
        |_| {},
    )
    .await
    .expect("initial plan");
    let initial_decisions: Vec<BookImportDecision> = book_ids
        .iter()
        .map(|book_id| BookImportDecision {
            book_id: book_id.clone(),
            import_file: true,
            restore_to_recent: false,
            import_position: false,
            import_bookmarks: false,
            selected_bookmark_indices: None,
            override_position_conflict: false,
        })
        .collect();
    execute_import(
        &paired,
        &receiver.db,
        &receiver.library,
        &mut initial_plan,
        &initial_decisions,
        &OrchestratorConfig::default(),
        &CancelToken::never(),
        |_| {},
        |_| {},
    )
    .await;

    let mut rx_ids_by_hash = std::collections::HashMap::new();
    {
        let mut rx = receiver.db.lock().expect("lock");
        let nb = rx.create_notebook("Notes").expect("nb");
        for hash in &book_ids {
            let doc = rx
                .list_documents()
                .expect("list")
                .into_iter()
                .find(|d| d.file_hash == *hash)
                .expect("imported doc");
            rx.update_document_cursor(&doc.id, &local_anchor, Some(0.2))
                .expect("set local cursor");
            rx.create_annotation(&CreateAnnotationInput {
                document_id: doc.id.clone(),
                notebook_id: nb.id.clone(),
                anchor: local_anchor.clone(),
                excerpt_text: Some("keep".to_owned()),
                excerpt_image_png: None,
                note: None,
                color: "#fde047".to_owned(),
                style: AnnotationStyle::Highlight,
                location_label: None,
                expected_file_hash: None,
            })
            .expect("annotate");
            rx.hide_document_from_recent(&doc.id).expect("hide");
            rx_ids_by_hash.insert(hash.clone(), doc.id);
        }
    }

    // Re-plan while all 5 hidden annotated books are still healthy on disk.
    let mut plan = plan_import(
        &paired,
        &receiver.db,
        &catalog.books,
        &OrchestratorConfig::default(),
        &CancelToken::never(),
        |_| {},
    )
    .await
    .expect("second plan");
    for book in &plan.summary().books {
        assert_eq!(book.state, BookSyncState::AlreadyPresent);
        assert!(book.local_hidden_from_recent);
    }

    let decisions = vec![
        BookImportDecision {
            book_id: src_pos_only.file_hash.clone(),
            import_file: false,
            restore_to_recent: false,
            import_position: true,
            import_bookmarks: false,
            selected_bookmark_indices: None,
            override_position_conflict: false,
        },
        BookImportDecision {
            book_id: src_bm_only.file_hash.clone(),
            import_file: false,
            restore_to_recent: false,
            import_position: false,
            import_bookmarks: true,
            selected_bookmark_indices: None,
            override_position_conflict: false,
        },
        BookImportDecision {
            book_id: src_pos_restore.file_hash.clone(),
            import_file: false,
            restore_to_recent: true,
            import_position: true,
            import_bookmarks: false,
            selected_bookmark_indices: None,
            override_position_conflict: false,
        },
        BookImportDecision {
            book_id: src_bm_restore.file_hash.clone(),
            import_file: false,
            restore_to_recent: true,
            import_position: false,
            import_bookmarks: true,
            selected_bookmark_indices: None,
            override_position_conflict: false,
        },
        BookImportDecision {
            book_id: src_all.file_hash.clone(),
            import_file: false,
            restore_to_recent: true,
            import_position: true,
            import_bookmarks: true,
            selected_bookmark_indices: None,
            override_position_conflict: false,
        },
    ];

    // Delete each annotated book's local copy AFTER file verification and BEFORE metadata writes.
    let rx_db_for_hook = Arc::clone(&receiver.db);
    let hooks = ExecuteTestHooks {
        before_metadata_writes: Some(Arc::new(move |_hash, doc_id| {
            let mut rx = rx_db_for_hook.lock().expect("lock");
            let deleted = rx
                .delete_managed_document_copy(doc_id)
                .expect("delete annotated copy before metadata writes");
            assert!(deleted.file_deleted);
            assert!(!deleted.document_deleted);
        })),
        ..ExecuteTestHooks::default()
    };

    let bytes_before = server.file_bytes_sent.load(Ordering::SeqCst);
    let report = execute_import_with_test_hooks(
        &paired,
        &receiver.db,
        &receiver.library,
        &mut plan,
        &decisions,
        &OrchestratorConfig::default(),
        &CancelToken::never(),
        &DefaultStageFactory,
        &hooks,
        |_| {},
        |_| {},
    )
    .await;

    assert_eq!(
        server.file_bytes_sent.load(Ordering::SeqCst),
        bytes_before,
        "blocked metadata writes must transfer 0 file bytes"
    );

    let res_for = |hash: &str| {
        report
            .books
            .iter()
            .find(|b| b.book_id == hash)
            .expect("book result")
    };

    // Every single combination must report MissingFile, keep the book hidden,
    // leave progress/bookmarks untouched, and mark selected components Blocked.
    let expected_cases = [
        (&src_pos_only.file_hash, true, false, false),
        (&src_bm_only.file_hash, false, true, false),
        (&src_pos_restore.file_hash, true, false, true),
        (&src_bm_restore.file_hash, false, true, true),
        (&src_all.file_hash, true, true, true),
    ];

    for (hash, want_pos, want_bm, want_restore) in expected_cases {
        let res = res_for(hash);
        assert_eq!(
            res.state,
            BookSyncState::MissingFile,
            "book {hash} must report MissingFile"
        );
        assert!(
            !res.restored_to_recent,
            "book {hash} must NOT be marked restored_to_recent"
        );
        if want_pos {
            assert!(
                matches!(res.position, ComponentOutcome::Blocked { .. }),
                "book {hash} position must be Blocked, got {:?}",
                res.position
            );
        } else {
            assert!(matches!(res.position, ComponentOutcome::Skipped { .. }));
        }
        if want_bm {
            assert!(
                matches!(res.bookmarks, ComponentOutcome::Blocked { .. }),
                "book {hash} bookmarks must be Blocked, got {:?}",
                res.bookmarks
            );
        } else {
            assert!(matches!(res.bookmarks, ComponentOutcome::Skipped { .. }));
        }
        if want_restore {
            assert!(
                matches!(
                    res.restore_to_recent,
                    Some(ComponentOutcome::Blocked { .. })
                ),
                "book {hash} restore_to_recent must be Blocked, got {:?}",
                res.restore_to_recent
            );
        } else {
            assert_eq!(res.restore_to_recent, None);
        }

        // Database row stayed hidden, cursor stayed at 0.2, and zero bookmarks were written.
        let doc_id = &rx_ids_by_hash[hash];
        let rx = receiver.db.lock().expect("lock");
        let doc = rx.get_document(doc_id).expect("annotated doc preserved");
        assert!(
            doc.hidden_from_recent_at.is_some(),
            "book {hash} must remain hidden from Recent when local file is missing"
        );
        assert_eq!(
            doc.last_progress,
            Some(0.2),
            "book {hash} progress must not be overwritten when local file is missing"
        );
        assert_eq!(doc.last_cursor_anchor, Some(local_anchor.clone()));
        let bms: Vec<_> = rx
            .list_bookmarks()
            .expect("list bookmarks")
            .into_iter()
            .filter(|b| b.document_id == *doc_id)
            .collect();
        assert!(
            bms.is_empty(),
            "book {hash} must not import bookmarks when local file is missing"
        );
    }

    // Re-planning guides the user to restore the missing files via LAN sync.
    let refreshed_plan = plan_import(
        &paired,
        &receiver.db,
        &catalog.books,
        &OrchestratorConfig::default(),
        &CancelToken::never(),
        |_| {},
    )
    .await
    .expect("refreshed plan");
    for book in &refreshed_plan.summary().books {
        assert_eq!(book.state, BookSyncState::MissingFile);
        assert!(book.needs_file_download);
    }
}

struct ManualWallClock {
    now_ms: Mutex<i64>,
}

impl ManualWallClock {
    fn new(start_ms: i64) -> Self {
        Self {
            now_ms: Mutex::new(start_ms),
        }
    }

    fn set(&self, ms: i64) {
        *self.now_ms.lock().expect("clock lock") = ms;
    }

    fn get(&self) -> i64 {
        *self.now_ms.lock().expect("clock lock")
    }
}

impl crate::pairing::WallClock for ManualWallClock {
    fn now_ms(&self) -> i64 {
        self.get()
    }
}

async fn start_trusted_share_server(
    source_db: Arc<Mutex<Database>>,
    clock: Arc<ManualWallClock>,
    snapshot_books: Vec<SnapshotBook>,
) -> (SocketAddrV4, String, Arc<SessionManager>, LanListenerHandle) {
    let bound = bind_auto_for_tests(
        Ipv4Addr::LOCALHOST,
        0..=0,
        AddressPolicy::loopback_for_tests(),
    )
    .expect("bind loopback");
    let addr = bound.local_addr;
    let store = Arc::new(crate::pairing::SqliteTrustedPairingStore::with_clock(
        Arc::clone(&source_db),
        clock,
        7,
    ));
    let (session, code) = SessionManager::new_with_pairing_store(
        SessionConfig {
            per_ip_max_attempts: 20,
            ..SessionConfig::default()
        },
        Arc::new(TokioMonotonicClock),
        SharePermissions {
            positions: true,
            bookmarks: true,
        },
        snapshot_books,
        store,
    )
    .expect("session");
    let session = Arc::new(session);
    let api = Arc::new(SqliteSourceApiHandler::new(source_db));
    let handler = Arc::new(LanHttpHandler::new(
        addr,
        Arc::clone(&session),
        api,
        HttpServerConfig::default(),
    ));
    let handle = LanListener::start(
        bound,
        PeerPolicy::loopback_for_tests(),
        Arc::new(LoopbackInterfaceProvider),
        Arc::new(TokioMonotonicClock),
        ListenerConfig::default(),
        handler,
    );
    session.attach_listener(handle.control());
    (addr, code.expose().to_owned(), session, handle)
}

#[tokio::test]
async fn trusted_device_reconnect_opt_in_restart_expiry_disable_forget_and_imposter_rejection_244()
{
    let source_dir = TempDir::new("trusted-src");
    let receiver_dir = TempDir::new("trusted-rx");
    let source_db_path = source_dir.path().join("source.sqlite3");
    let receiver_db_path = receiver_dir.path().join("receiver.sqlite3");

    let t0 = 1_700_000_000_000i64;
    let wall_clock = Arc::new(ManualWallClock::new(t0));
    let ms_per_day = 86_400_000i64;

    // Seed a book on the source so we can also verify authenticated catalog fetches after reconnect.
    let doc_path = source_dir.path().join("book.txt");
    std::fs::write(&doc_path, b"Chapter 1\nTrusted reconnect book.\n").expect("write book");
    let snapshot_books = {
        let db = Database::open(&source_db_path).expect("open source db");
        let doc = db.register_document(&doc_path).expect("register book");
        vec![SnapshotBook {
            document_id: doc.id,
            snapshot_file_hash: doc.file_hash,
        }]
    };

    let receiver_device_id = {
        let mut rx_db = Database::open(&receiver_db_path).expect("open rx db");
        rx_db.get_or_create_lan_device_id().expect("rx device id")
    };

    // Session 1: New device cannot reconnect without a code; must pair via 6-digit code.
    let source_db = Arc::new(Mutex::new(
        Database::open(&source_db_path).expect("open source db"),
    ));
    let (addr1, code1, _session1, mut handle1) = start_trusted_share_server(
        Arc::clone(&source_db),
        Arc::clone(&wall_clock),
        snapshot_books.clone(),
    )
    .await;

    let client1 =
        LanClient::from_addr_for_tests(addr1, LanClientConfig::default()).expect("client");
    let hello1 = client1.hello(&CancelToken::never()).await.expect("hello");
    let source_id = hello1.source_id.clone().expect("sourceId advertised");
    let challenge1 = hello1
        .reconnect_challenge
        .clone()
        .expect("reconnectChallenge advertised");

    // Unknown device trying code-free reconnect gets `lan_code_required`.
    let err = client1
        .reconnect(
            "unknown-pairing",
            &receiver_device_id,
            &challenge1,
            "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            &CancelToken::never(),
        )
        .await
        .expect_err("unpaired device must enter code");
    assert_eq!(err.code(), "lan_code_required");

    // Generate receiver-local Ed25519 keypair (private key NEVER crosses HTTP).
    let signing_key1 = crate::pairing::DeviceSigningKey::generate().expect("generate ed25519 key");
    let public_key1 = signing_key1.public_key_b64();
    let private_key1_b64 = signing_key1.to_private_key_b64();
    let pair_proof1 = signing_key1.sign_pair_proof(&source_id, &receiver_device_id, &challenge1);

    async fn raw_post(addr: SocketAddrV4, path: &str, body: String) -> String {
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
        let mut stream = tokio::net::TcpStream::connect(addr)
            .await
            .expect("raw tcp connect");
        let http_req = format!(
            "POST {path} HTTP/1.1\r\nHost: {addr}\r\nX-SynapseRead-Protocol: 1\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        stream
            .write_all(http_req.as_bytes())
            .await
            .expect("write raw request");
        let mut raw_resp = Vec::new();
        stream
            .read_to_end(&mut raw_resp)
            .await
            .expect("read raw response");
        String::from_utf8(raw_resp).expect("utf-8 HTTP response")
    }

    // 1. Unauthenticated downgrade attempt (plaintext `code` + `clientPublicKey` without SPAKE2)
    //    MUST be rejected and persist zero trusted devices.
    let downgrade_body = serde_json::to_string(&crate::wire::PairRequest {
        code: Some(code1.clone()),
        attempt_id: None,
        client_device_id: Some(receiver_device_id.clone()),
        client_public_key: Some(public_key1.clone()),
        key_proof: Some(pair_proof1.clone()),
        confirm_a: None,
    })
    .expect("serialize downgrade body");
    let downgrade_resp = raw_post(addr1, "/v1/pair", downgrade_body).await;
    assert!(
        downgrade_resp.starts_with("HTTP/1.1 400 Bad Request"),
        "unauthenticated code + publicKey must be rejected: {downgrade_resp}"
    );
    assert!(
        source_db
            .lock()
            .expect("lock source db")
            .list_lan_trusted_receivers(t0)
            .expect("list")
            .is_empty()
    );

    // 2. Active MITM public-key substitution during SPAKE2 MUST fail binding verification
    //    and register ZERO trusted devices.
    let rogue_key = crate::pairing::DeviceSigningKey::generate().expect("rogue key");
    let rogue_pubkey = rogue_key.public_key_b64();
    let rogue_pop = rogue_key.sign_pair_proof(&source_id, &receiver_device_id, &challenge1);
    {
        let (mitm_client_state, mitm_client_share) =
            crate::spake2::Spake2ClientState::start(&source_id, &receiver_device_id, &code1)
                .expect("start spake2");
        let start_body = serde_json::to_string(&crate::wire::PairStartRequest {
            client_device_id: receiver_device_id.clone(),
            client_share: mitm_client_share,
        })
        .expect("serialize start");
        let start_http = raw_post(addr1, "/v1/pair/start", start_body).await;
        assert!(start_http.starts_with("HTTP/1.1 200 OK"));
        let (_, start_json) = start_http.split_once("\r\n\r\n").expect("split start");
        let start_resp: crate::wire::PairStartResponse =
            serde_json::from_str(start_json).expect("parse start");
        // Legitimate client computes confirmA bound to `public_key1` + `pair_proof1`.
        let legit_conf = mitm_client_state
            .finish(
                &start_resp.server_share,
                &challenge1,
                &public_key1,
                &pair_proof1,
            )
            .expect("finish spake2");
        // MITM substitutes `rogue_pubkey` + `rogue_pop` while forwarding `confirmA`.
        let tampered_pair_body = serde_json::to_string(&crate::wire::PairRequest {
            code: None,
            attempt_id: Some(start_resp.attempt_id),
            client_device_id: Some(receiver_device_id.clone()),
            client_public_key: Some(rogue_pubkey.clone()),
            key_proof: Some(rogue_pop.clone()),
            confirm_a: Some(legit_conf.confirm_a().to_owned()),
        })
        .expect("serialize tampered pair");
        let tampered_http = raw_post(addr1, "/v1/pair", tampered_pair_body).await;
        assert!(
            tampered_http.starts_with("HTTP/1.1 401 Unauthorized"),
            "MITM public-key substitution must fail PAKE binding: {tampered_http}"
        );
        assert!(
            source_db
                .lock()
                .expect("lock source db")
                .list_lan_trusted_receivers(t0)
                .expect("list")
                .is_empty()
        );
    }

    // 3. Mismatched Ed25519 Proof-of-Possession signature even inside valid SPAKE2 is rejected.
    let err = client1
        .pair_authenticated(
            &code1,
            &source_id,
            &challenge1,
            crate::pairing::ClientPairingRegistration {
                client_device_id: &receiver_device_id,
                client_public_key: &public_key1,
                key_proof: &rogue_pop,
            },
            &CancelToken::never(),
        )
        .await
        .expect_err("mismatched PoP signature must fail");
    assert_eq!(err.code(), "lan_auth_invalid");

    // 4. Execute genuine RFC 9382 SPAKE2 pairing over raw TCP to inspect EVERY wire byte
    //    (`POST /v1/pair/start` + `POST /v1/pair`, `[P1]` regression).
    let (spake_state1, client_share1) =
        crate::spake2::Spake2ClientState::start(&source_id, &receiver_device_id, &code1)
            .expect("start spake2");
    let raw_start_req_body = serde_json::to_string(&crate::wire::PairStartRequest {
        client_device_id: receiver_device_id.clone(),
        client_share: client_share1,
    })
    .expect("serialize pair/start request");
    assert!(
        !raw_start_req_body.contains(&code1) && !raw_start_req_body.contains(&private_key1_b64),
        "plaintext /v1/pair/start must contain neither 6-digit code nor private key"
    );
    let raw_start_http_response = raw_post(addr1, "/v1/pair/start", raw_start_req_body).await;
    assert!(
        raw_start_http_response.starts_with("HTTP/1.1 200 OK"),
        "expected 200 OK on /v1/pair/start, got: {raw_start_http_response}"
    );
    let (_, raw_start_resp_body) = raw_start_http_response
        .split_once("\r\n\r\n")
        .expect("HTTP headers/body separator");
    assert!(
        !raw_start_resp_body.contains("serverConfirm") && !raw_start_resp_body.contains(&code1),
        "Round 1 /v1/pair/start response must emit zero key confirmation MAC"
    );
    let start_wire: crate::wire::PairStartResponse =
        serde_json::from_str(raw_start_resp_body).expect("parse PairStartResponse");

    let confirmation1 = spake_state1
        .finish(
            &start_wire.server_share,
            &challenge1,
            &public_key1,
            &pair_proof1,
        )
        .expect("finish spake2");
    let captured_confirm_a = confirmation1.confirm_a().to_owned();
    let raw_pair_req_body = serde_json::to_string(&crate::wire::PairRequest {
        code: None,
        attempt_id: Some(start_wire.attempt_id),
        client_device_id: Some(receiver_device_id.clone()),
        client_public_key: Some(public_key1.clone()),
        key_proof: Some(pair_proof1.clone()),
        confirm_a: Some(captured_confirm_a.clone()),
    })
    .expect("serialize pair request");
    assert!(
        !raw_pair_req_body.contains(&code1) && !raw_pair_req_body.contains(&private_key1_b64),
        "PAKE /v1/pair request must never contain plaintext 6-digit code or receiver private key"
    );
    let raw_pair_http_response = raw_post(addr1, "/v1/pair", raw_pair_req_body).await;
    let (_, raw_pair_resp_body) = raw_pair_http_response
        .split_once("\r\n\r\n")
        .expect("HTTP headers/body separator");
    assert!(
        raw_pair_http_response.starts_with("HTTP/1.1 200 OK"),
        "expected 200 OK on /v1/pair, got: {raw_pair_http_response}"
    );
    assert!(
        !raw_pair_resp_body.contains("secret") && !raw_pair_resp_body.contains(&private_key1_b64),
        "plaintext /v1/pair response must carry zero secret/private-key material: {raw_pair_resp_body}"
    );
    let wire_pair_resp: crate::wire::PairResponse =
        serde_json::from_str(raw_pair_resp_body).expect("parse PairResponse");
    let captured_session_token = wire_pair_resp.token.clone();
    let issued_wire = wire_pair_resp
        .pairing
        .expect("source issues non-secret pairing metadata");
    assert_eq!(issued_wire.source_id, source_id);
    let captured_server_confirm = issued_wire
        .server_confirm
        .clone()
        .expect("source emits SPAKE2 serverConfirm");
    assert!(
        confirmation1.verify_server_confirm(&captured_server_confirm),
        "client must verify mutual SPAKE2 serverConfirm"
    );
    let issued = crate::pairing::IssuedPairing {
        source_id: issued_wire.source_id,
        pairing_id: issued_wire.pairing_id,
        server_confirm: issued_wire.server_confirm,
    };

    // Save private key locally on receiver DB (never sent over HTTP).
    {
        let mut rx_db = Database::open(&receiver_db_path).expect("open rx db");
        rx_db
            .upsert_lan_saved_source_pairing(
                &issued.source_id,
                &issued.pairing_id,
                &receiver_device_id,
                &private_key1_b64,
                t0,
            )
            .expect("save pairing on receiver");
    }

    // Stop session 1 cleanly.
    handle1.stop();
    handle1.wait_stopped().await;

    // Session 2 (opt-in still OFF): code-free reconnect MUST be rejected until enabled on source!
    let (addr2, _code2, _session2, mut handle2) = start_trusted_share_server(
        Arc::clone(&source_db),
        Arc::clone(&wall_clock),
        snapshot_books.clone(),
    )
    .await;
    let client2 =
        LanClient::from_addr_for_tests(addr2, LanClientConfig::default()).expect("client2");
    let hello2 = client2.hello(&CancelToken::never()).await.expect("hello2");
    let challenge2 = hello2.reconnect_challenge.expect("challenge2");
    assert_ne!(
        challenge1, challenge2,
        "each session gets a fresh challenge"
    );
    let proof2 = signing_key1.sign_reconnect_proof(
        &issued.source_id,
        &issued.pairing_id,
        &receiver_device_id,
        &challenge2,
    );
    let err = client2
        .reconnect(
            &issued.pairing_id,
            &receiver_device_id,
            &challenge2,
            &proof2,
            &CancelToken::never(),
        )
        .await
        .expect_err("opt-in disabled must require code");
    assert_eq!(err.code(), "lan_code_required");

    // Enable code-free reconnect on source with 14-day retention.
    {
        let mut db = source_db.lock().expect("lock source db");
        let updated = db
            .update_lan_trusted_receiver(&issued.pairing_id, Some(true), Some(14), t0 + 1000)
            .expect("enable code-free reconnect");
        assert!(updated.allow_code_free_reconnect);
        assert_eq!(updated.retention_days, 14);
    }

    // Passive eavesdropper who captured 100% of session 1 wire traffic (`pair_proof1`,
    // `public_key1`, `code1`, `captured_confirm_a`, `captured_server_confirm`,
    // `captured_session_token`) CANNOT authenticate in session 2!
    for captured_material in [
        pair_proof1.as_str(),
        public_key1.as_str(),
        code1.as_str(),
        captured_confirm_a.as_str(),
        captured_server_confirm.as_str(),
        captured_session_token.as_str(),
    ] {
        let err = client2
            .reconnect(
                &issued.pairing_id,
                &receiver_device_id,
                &challenge2,
                captured_material,
                &CancelToken::never(),
            )
            .await
            .expect_err("material captured from plaintext /v1/pair must never authenticate later");
        assert_eq!(err.code(), "lan_code_required");
    }

    // Same-IP imposter with a different Ed25519 key MUST still be rejected.
    let imposter_proof = rogue_key.sign_reconnect_proof(
        &issued.source_id,
        &issued.pairing_id,
        &receiver_device_id,
        &challenge2,
    );
    let err = client2
        .reconnect(
            &issued.pairing_id,
            &receiver_device_id,
            &challenge2,
            &imposter_proof,
            &CancelToken::never(),
        )
        .await
        .expect_err("imposter on same IP without private key must enter code");
    assert_eq!(err.code(), "lan_code_required");

    // Replaying proof computed for session 1's challenge MUST be rejected.
    let stale_proof = signing_key1.sign_reconnect_proof(
        &issued.source_id,
        &issued.pairing_id,
        &receiver_device_id,
        &challenge1,
    );
    let err = client2
        .reconnect(
            &issued.pairing_id,
            &receiver_device_id,
            &challenge1,
            &stale_proof,
            &CancelToken::never(),
        )
        .await
        .expect_err("replayed challenge must be rejected");
    assert_eq!(err.code(), "lan_code_required");

    // Valid allowed receiver reconnects WITHOUT entering a pairing code!
    let paired2 = client2
        .reconnect(
            &issued.pairing_id,
            &receiver_device_id,
            &challenge2,
            &proof2,
            &CancelToken::never(),
        )
        .await
        .expect("trusted code-free reconnect succeeds");
    let catalog = paired2
        .catalog(&CancelToken::never())
        .await
        .expect("catalog works over reconnected session");
    assert_eq!(catalog.books.len(), 1);

    // Single-receiver session limit still enforced while paired via reconnect (`lan_session_busy`).
    let err = client2
        .reconnect(
            &issued.pairing_id,
            &receiver_device_id,
            &challenge2,
            &proof2,
            &CancelToken::never(),
        )
        .await
        .expect_err("second reconnect while paired returns session busy");
    assert_eq!(err.code(), "lan_session_busy");

    paired2
        .session_end(&CancelToken::never())
        .await
        .expect("end session 2");
    handle2.wait_stopped().await;
    drop(source_db);

    // Session 3 (simulated app restart on BOTH source and receiver, 10 days later — within 14-day retention):
    wall_clock.set(t0 + 10 * ms_per_day);
    let reopened_source_db = Arc::new(Mutex::new(
        Database::open(&source_db_path).expect("reopen source db"),
    ));
    let reopened_rx_db = Database::open(&receiver_db_path).expect("reopen rx db");
    let (addr3, _code3, _session3, mut handle3) = start_trusted_share_server(
        Arc::clone(&reopened_source_db),
        Arc::clone(&wall_clock),
        snapshot_books.clone(),
    )
    .await;
    let client3 =
        LanClient::from_addr_for_tests(addr3, LanClientConfig::default()).expect("client3");
    let hello3 = client3.hello(&CancelToken::never()).await.expect("hello3");
    let saved = reopened_rx_db
        .get_lan_saved_source_pairing(hello3.source_id.as_deref().expect("source id"))
        .expect("lookup saved")
        .expect("saved pairing survives restart");
    let reloaded_key =
        crate::pairing::DeviceSigningKey::from_private_key_b64(&saved.private_key_b64)
            .expect("reload private key after restart");
    let challenge3 = hello3.reconnect_challenge.expect("challenge3");
    let proof3 = reloaded_key.sign_reconnect_proof(
        &saved.source_id,
        &saved.pairing_id,
        &saved.receiver_device_id,
        &challenge3,
    );
    let paired3 = client3
        .reconnect(
            &saved.pairing_id,
            &saved.receiver_device_id,
            &challenge3,
            &proof3,
            &CancelToken::never(),
        )
        .await
        .expect("code-free reconnect survives app restart within retention");
    paired3
        .session_end(&CancelToken::never())
        .await
        .expect("end session 3");
    handle3.wait_stopped().await;

    // Session 4: Disabling code-free reconnect restores the code prompt.
    {
        let mut db = reopened_source_db.lock().expect("lock source db");
        db.update_lan_trusted_receiver(&saved.pairing_id, Some(false), None, wall_clock.get())
            .expect("disable reconnect");
    }
    let (addr4, _code4, _session4, mut handle4) = start_trusted_share_server(
        Arc::clone(&reopened_source_db),
        Arc::clone(&wall_clock),
        snapshot_books.clone(),
    )
    .await;
    let client4 =
        LanClient::from_addr_for_tests(addr4, LanClientConfig::default()).expect("client4");
    let hello4 = client4.hello(&CancelToken::never()).await.expect("hello4");
    let challenge4 = hello4.reconnect_challenge.expect("challenge4");
    let proof4 = reloaded_key.sign_reconnect_proof(
        &saved.source_id,
        &saved.pairing_id,
        &saved.receiver_device_id,
        &challenge4,
    );
    let err = client4
        .reconnect(
            &saved.pairing_id,
            &saved.receiver_device_id,
            &challenge4,
            &proof4,
            &CancelToken::never(),
        )
        .await
        .expect_err("disabling reconnect restores code prompt");
    assert_eq!(err.code(), "lan_code_required");

    // Re-enable, then advance clock past retention expiry (15 days later) -> restores code prompt!
    {
        let mut db = reopened_source_db.lock().expect("lock source db");
        db.update_lan_trusted_receiver(&saved.pairing_id, Some(true), None, wall_clock.get())
            .expect("re-enable reconnect");
    }
    wall_clock.set(t0 + 15 * ms_per_day);
    let err = client4
        .reconnect(
            &saved.pairing_id,
            &saved.receiver_device_id,
            &challenge4,
            &proof4,
            &CancelToken::never(),
        )
        .await
        .expect_err("expired pairing restores code prompt");
    assert_eq!(err.code(), "lan_code_required");
    handle4.stop();
    handle4.wait_stopped().await;

    // Session 5: Fresh pairing -> allow -> forget -> restores code prompt.
    let (addr5, code5, _session5, mut handle5) = start_trusted_share_server(
        Arc::clone(&reopened_source_db),
        Arc::clone(&wall_clock),
        snapshot_books.clone(),
    )
    .await;
    let client5 =
        LanClient::from_addr_for_tests(addr5, LanClientConfig::default()).expect("client5");
    let hello5 = client5.hello(&CancelToken::never()).await.expect("hello5");
    let challenge5 = hello5.reconnect_challenge.expect("challenge5");
    let signing_key5 = crate::pairing::DeviceSigningKey::generate().expect("key5");
    let pub5 = signing_key5.public_key_b64();
    let pop5 = signing_key5.sign_pair_proof(&source_id, &receiver_device_id, &challenge5);
    let (paired5, issued5) = client5
        .pair_authenticated(
            &code5,
            &source_id,
            &challenge5,
            crate::pairing::ClientPairingRegistration {
                client_device_id: &receiver_device_id,
                client_public_key: &pub5,
                key_proof: &pop5,
            },
            &CancelToken::never(),
        )
        .await
        .expect("re-pair with SPAKE2");
    {
        let mut db = reopened_source_db.lock().expect("lock source db");
        db.update_lan_trusted_receiver(&issued5.pairing_id, Some(true), Some(7), wall_clock.get())
            .expect("allow");
        assert!(
            db.forget_lan_trusted_receiver(&issued5.pairing_id)
                .expect("forget")
        );
    }
    paired5
        .session_end(&CancelToken::never())
        .await
        .expect("end session 5");
    handle5.wait_stopped().await;

    let (addr6, _code6, _session6, mut handle6) = start_trusted_share_server(
        Arc::clone(&reopened_source_db),
        Arc::clone(&wall_clock),
        snapshot_books,
    )
    .await;
    let client6 =
        LanClient::from_addr_for_tests(addr6, LanClientConfig::default()).expect("client6");
    let hello6 = client6.hello(&CancelToken::never()).await.expect("hello6");
    let challenge6 = hello6.reconnect_challenge.expect("challenge6");
    let proof6 = signing_key5.sign_reconnect_proof(
        &issued5.source_id,
        &issued5.pairing_id,
        &receiver_device_id,
        &challenge6,
    );
    let err = client6
        .reconnect(
            &issued5.pairing_id,
            &receiver_device_id,
            &challenge6,
            &proof6,
            &CancelToken::never(),
        )
        .await
        .expect_err("forgotten pairing restores code prompt");
    assert_eq!(err.code(), "lan_code_required");
    handle6.stop();
    handle6.wait_stopped().await;
}

#[tokio::test]
async fn receiver_never_downgrades_to_plaintext_code_when_hello_lacks_pake_capabilities_244() {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

    // Unauthenticated `/v1/hello` responses that either advertise legacy v1
    // or claim v2 `listening` while omitting `sourceId` or `reconnectChallenge`
    // must fail with `lan_protocol_incompatible` without EVER transmitting a
    // plaintext pairing code.
    let cases = [
        (
            "v2_missing_source_id",
            r#"{"protocol":2,"minProtocol":2,"app":"synapseread","sessionState":"listening","reconnectChallenge":"nonce-only"}"#,
        ),
        (
            "v2_missing_reconnect_challenge_while_listening",
            r#"{"protocol":2,"minProtocol":2,"app":"synapseread","sourceId":"src-only-1","sessionState":"listening"}"#,
        ),
        (
            "legacy_v1_missing_both_capabilities",
            r#"{"protocol":1,"minProtocol":1,"app":"synapseread"}"#,
        ),
    ];

    let secret_code = "482910";
    let signing_key = crate::pairing::DeviceSigningKey::generate().expect("generate key");

    for (label, hello_body) in cases {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind mock hello server");
        let addr = match listener.local_addr().expect("local addr") {
            std::net::SocketAddr::V4(v4) => v4,
            std::net::SocketAddr::V6(_) => panic!("expected ipv4"),
        };

        let request_count = Arc::new(AtomicUsize::new(0));
        let received_code = Arc::new(AtomicBool::new(false));
        let count_for_task = Arc::clone(&request_count);
        let code_for_task = Arc::clone(&received_code);
        let body_owned = hello_body.to_owned();

        let server_task = tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                if n == 0 {
                    continue;
                }
                count_for_task.fetch_add(1, Ordering::SeqCst);
                let text = String::from_utf8_lossy(&buf[..n]);
                if text.contains(secret_code) {
                    code_for_task.store(true, Ordering::SeqCst);
                }
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{body_owned}",
                    body_owned.len()
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            }
        });

        let client =
            LanClient::from_addr_for_tests(addr, LanClientConfig::default()).expect("client");
        let hello = client
            .hello(&CancelToken::never())
            .await
            .expect("hello succeeds");
        let err = client
            .pair_authenticated_from_hello(
                &hello,
                secret_code,
                "recv-downgrade-test",
                &signing_key,
                &CancelToken::never(),
            )
            .await
            .expect_err("missing PAKE capability must refuse plaintext downgrade");

        assert_eq!(
            err.code(),
            "lan_protocol_incompatible",
            "case {label} must return lan_protocol_incompatible"
        );
        assert_eq!(
            request_count.load(Ordering::SeqCst),
            1,
            "case {label} must send ONLY GET /v1/hello and zero follow-up pairing requests"
        );
        assert!(
            !received_code.load(Ordering::SeqCst),
            "case {label} must never transmit the 6-digit code in plaintext"
        );

        server_task.abort();
    }
}

#[tokio::test]
async fn pake_session_rejects_plaintext_code_and_compat_session_cannot_register_persistent_key_244()
{
    let temp = TempDir::new("pake-isolation");
    let source_db_path = temp.path().join("source-isolation.db");
    let book_path = temp.path().join("book.txt");
    std::fs::write(&book_path, b"Isolation book content.\n").expect("write book");

    let snapshot_books = {
        let db = Database::open(&source_db_path).expect("open source db");
        let doc = db.register_document(&book_path).expect("register");
        vec![SnapshotBook {
            document_id: doc.id,
            snapshot_file_hash: doc.file_hash,
        }]
    };
    let t0 = 1_770_000_000_000i64;
    let wall_clock = Arc::new(ManualWallClock::new(t0));
    let source_db = Arc::new(Mutex::new(
        Database::open(&source_db_path).expect("open source db"),
    ));

    // Part A: PAKE-enabled session (with TrustedPairingStore) MUST reject plaintext
    // `{"code": "..."}` pairing on `POST /v1/pair` so the same code cannot be downgraded.
    let (pake_addr, pake_code, _pake_session, mut pake_handle) = start_trusted_share_server(
        Arc::clone(&source_db),
        Arc::clone(&wall_clock),
        snapshot_books.clone(),
    )
    .await;
    let pake_client =
        LanClient::from_addr_for_tests(pake_addr, LanClientConfig::default()).expect("pake client");
    let err = pake_client
        .pair(&pake_code, &CancelToken::never())
        .await
        .expect_err("PAKE-enabled session must reject plaintext code pairing");
    assert_eq!(err.code(), "lan_auth_invalid");

    // Genuine SPAKE2 pairing on the same session still succeeds cleanly afterward.
    let hello = pake_client
        .hello(&CancelToken::never())
        .await
        .expect("hello");
    let signing_key = crate::pairing::DeviceSigningKey::generate().expect("key");
    let (paired_pake, _issued) = pake_client
        .pair_authenticated_from_hello(
            &hello,
            &pake_code,
            "recv-isolation-1",
            &signing_key,
            &CancelToken::never(),
        )
        .await
        .expect("SPAKE2 pairing succeeds");
    paired_pake
        .session_end(&CancelToken::never())
        .await
        .expect("end pake session");
    pake_handle.wait_stopped().await;

    let count_before_compat = source_db
        .lock()
        .expect("lock db")
        .list_lan_trusted_receivers(t0)
        .expect("list")
        .len();
    assert_eq!(count_before_compat, 1);

    // Part B: Standalone ephemeral compatibility session (no TrustedPairingStore, independent
    // code) advertises no PAKE capability fields, rejects SPAKE2/reconnect, allows ephemeral
    // code pairing only (`pairing: None`), and NEVER writes to `lan_trusted_receivers`.
    let clock = Arc::new(TokioMonotonicClock);
    let (compat_session, compat_code) = SessionManager::new(
        SessionConfig::default(),
        clock.clone(),
        SharePermissions {
            positions: true,
            bookmarks: true,
        },
        snapshot_books,
    )
    .expect("create compat session");
    let compat_session = Arc::new(compat_session);
    let api = Arc::new(SqliteSourceApiHandler::new(Arc::clone(&source_db)));
    let bound = bind_auto_for_tests(
        Ipv4Addr::LOCALHOST,
        0..=0,
        AddressPolicy::loopback_for_tests(),
    )
    .expect("bind compat");
    let compat_addr = bound.local_addr;
    let handler = Arc::new(LanHttpHandler::new(
        compat_addr,
        Arc::clone(&compat_session),
        api,
        HttpServerConfig::default(),
    ));
    let mut compat_handle = LanListener::start(
        bound,
        PeerPolicy::loopback_for_tests(),
        Arc::new(LoopbackInterfaceProvider),
        clock,
        ListenerConfig::default(),
        handler,
    );
    compat_session.attach_listener(compat_handle.control());

    let compat_client =
        LanClient::from_addr_for_tests(compat_addr, LanClientConfig::default()).expect("client");
    let compat_hello = compat_client
        .hello(&CancelToken::never())
        .await
        .expect("compat hello");
    assert!(compat_hello.source_id.is_none());
    assert!(compat_hello.reconnect_challenge.is_none());

    // Modern SPAKE2 receiver refuses to downgrade against the ephemeral compat session.
    let compat_downgrade_err = compat_client
        .pair_authenticated_from_hello(
            &compat_hello,
            compat_code.expose(),
            "recv-isolation-2",
            &signing_key,
            &CancelToken::never(),
        )
        .await
        .expect_err("modern receiver refuses compat session without SPAKE2");
    assert_eq!(compat_downgrade_err.code(), "lan_protocol_incompatible");

    // Direct SPAKE2 / reconnect attempts against compat session are rejected.
    let dummy_key = crate::pairing::DeviceSigningKey::generate().expect("dummy key");
    let dummy_pub = dummy_key.public_key_b64();
    let dummy_pop = dummy_key.sign_pair_proof("src-fake", "recv-isolation-2", "fake-challenge");
    let pake_on_compat_err = compat_client
        .pair_authenticated(
            compat_code.expose(),
            "src-fake",
            "fake-challenge",
            crate::pairing::ClientPairingRegistration {
                client_device_id: "recv-isolation-2",
                client_public_key: &dummy_pub,
                key_proof: &dummy_pop,
            },
            &CancelToken::never(),
        )
        .await
        .expect_err("compat session must reject SPAKE2 key registration");
    assert_eq!(pake_on_compat_err.code(), "lan_auth_invalid");

    // Ephemeral-only code pairing succeeds with zero persistent rows added.
    let paired_compat = compat_client
        .pair(compat_code.expose(), &CancelToken::never())
        .await
        .expect("ephemeral compat pairing succeeds");
    paired_compat
        .session_end(&CancelToken::never())
        .await
        .expect("end compat session");
    compat_handle.wait_stopped().await;

    let count_after_compat = source_db
        .lock()
        .expect("lock db")
        .list_lan_trusted_receivers(t0)
        .expect("list")
        .len();
    assert_eq!(
        count_after_compat, count_before_compat,
        "ephemeral compatibility session must never write persistent pairing records"
    );
}

#[tokio::test]
async fn v2_peer_reports_busy_locked_expired_and_recovers_after_regenerate_244() {
    use crate::wire::HelloSessionState;

    let temp = TempDir::new("v2-session-states");
    let source_db_path = temp.path().join("source-states.db");
    let book_path = temp.path().join("book.txt");
    std::fs::write(&book_path, b"Session state test content.\n").expect("write book");
    let snapshot_books = {
        let db = Database::open(&source_db_path).expect("open source db");
        let doc = db.register_document(&book_path).expect("register");
        vec![SnapshotBook {
            document_id: doc.id,
            snapshot_file_hash: doc.file_hash,
        }]
    };

    let t0 = 1_780_000_000_000i64;
    let wall_clock = Arc::new(ManualWallClock::new(t0));
    let source_db = Arc::new(Mutex::new(
        Database::open(&source_db_path).expect("open source db"),
    ));

    // 1. Occupied (`Paired`): second v2 receiver MUST get `lan_session_busy`,
    //    NOT `lan_protocol_incompatible`.
    let (addr1, code1, _session1, mut handle1) = start_trusted_share_server(
        Arc::clone(&source_db),
        Arc::clone(&wall_clock),
        snapshot_books.clone(),
    )
    .await;
    let client_a =
        LanClient::from_addr_for_tests(addr1, LanClientConfig::default()).expect("client a");
    let hello_a = client_a
        .hello(&CancelToken::never())
        .await
        .expect("hello a");
    assert_eq!(hello_a.protocol, crate::http::PAKE_PROTOCOL_VERSION);
    assert_eq!(hello_a.min_protocol, crate::http::PAKE_PROTOCOL_VERSION);
    assert_eq!(hello_a.session_state, Some(HelloSessionState::Listening));
    let key_a = crate::pairing::DeviceSigningKey::generate().expect("key a");
    let (paired_a, _) = client_a
        .pair_authenticated_from_hello(
            &hello_a,
            &code1,
            "recv-busy-a",
            &key_a,
            &CancelToken::never(),
        )
        .await
        .expect("first receiver pairs");

    let client_b =
        LanClient::from_addr_for_tests(addr1, LanClientConfig::default()).expect("client b");
    let hello_b = client_b
        .hello(&CancelToken::never())
        .await
        .expect("hello b");
    assert_eq!(hello_b.protocol, crate::http::PAKE_PROTOCOL_VERSION);
    assert_eq!(hello_b.min_protocol, crate::http::PAKE_PROTOCOL_VERSION);
    assert!(hello_b.source_id.is_some());
    assert_eq!(hello_b.session_state, Some(HelloSessionState::Paired));
    assert!(hello_b.reconnect_challenge.is_none());

    let key_b = crate::pairing::DeviceSigningKey::generate().expect("key b");
    let busy_err = client_b
        .pair_authenticated_from_hello(
            &hello_b,
            &code1,
            "recv-busy-b",
            &key_b,
            &CancelToken::never(),
        )
        .await
        .expect_err("second receiver must see lan_session_busy");
    assert_eq!(busy_err.code(), "lan_session_busy");
    assert_eq!(
        hello_b
            .ensure_v2_listening()
            .expect_err("reconnect path must also report busy")
            .code(),
        "lan_session_busy"
    );

    paired_a
        .session_end(&CancelToken::never())
        .await
        .expect("end a");
    handle1.wait_stopped().await;

    // 2. Locked (`CodeLocked`) after 5 failed attempts -> reports `lan_attempts_exceeded`,
    //    then `regenerate_code()` restores `Listening` and pairing succeeds with new code.
    let (addr2, code2, session2, mut handle2) = start_trusted_share_server(
        Arc::clone(&source_db),
        Arc::clone(&wall_clock),
        snapshot_books.clone(),
    )
    .await;
    let client2 =
        LanClient::from_addr_for_tests(addr2, LanClientConfig::default()).expect("client2");
    let wrong_code = if code2 == "000000" {
        "111111"
    } else {
        "000000"
    };
    let hello2 = client2.hello(&CancelToken::never()).await.expect("hello2");
    for attempt in 1..=5 {
        let err = client2
            .pair_authenticated_from_hello(
                &hello2,
                wrong_code,
                "recv-lock-test",
                &key_b,
                &CancelToken::never(),
            )
            .await
            .expect_err("wrong code fails");
        if attempt < 5 {
            assert_eq!(err.code(), "lan_auth_invalid");
        } else {
            assert_eq!(err.code(), "lan_attempts_exceeded");
        }
    }

    let hello_locked = client2
        .hello(&CancelToken::never())
        .await
        .expect("hello while locked");
    assert_eq!(
        hello_locked.session_state,
        Some(HelloSessionState::CodeLocked)
    );
    assert!(hello_locked.reconnect_challenge.is_none());
    let locked_err = client2
        .pair_authenticated_from_hello(
            &hello_locked,
            &code2,
            "recv-lock-test",
            &key_b,
            &CancelToken::never(),
        )
        .await
        .expect_err("locked source must report lan_attempts_exceeded, not incompatible");
    assert_eq!(locked_err.code(), "lan_attempts_exceeded");
    assert_eq!(
        hello_locked
            .ensure_v2_listening()
            .expect_err("reconnect path must also report locked")
            .code(),
        "lan_attempts_exceeded"
    );

    // Regenerate code -> fresh challenge, `Listening`, SPAKE2 pairing succeeds!
    let regenerated = session2.regenerate_code().expect("regenerate code");
    let hello_regen = client2
        .hello(&CancelToken::never())
        .await
        .expect("hello after regenerate");
    assert_eq!(
        hello_regen.session_state,
        Some(HelloSessionState::Listening)
    );
    assert!(hello_regen.reconnect_challenge.is_some());
    assert_ne!(hello_regen.reconnect_challenge, hello2.reconnect_challenge);
    let (paired_regen, _) = client2
        .pair_authenticated_from_hello(
            &hello_regen,
            regenerated.expose(),
            "recv-lock-test",
            &key_b,
            &CancelToken::never(),
        )
        .await
        .expect("pairing succeeds after regenerate_code");
    paired_regen
        .session_end(&CancelToken::never())
        .await
        .expect("end regen");
    handle2.wait_stopped().await;

    // 3. Expired (`Off`) -> reports `lan_auth_expired`, NOT `lan_protocol_incompatible`.
    struct StepMonotonicClock(Mutex<tokio::time::Instant>);
    impl crate::MonotonicClock for StepMonotonicClock {
        fn now(&self) -> tokio::time::Instant {
            *self.0.lock().expect("clock lock")
        }
    }
    let mono_clock = Arc::new(StepMonotonicClock(Mutex::new(tokio::time::Instant::now())));
    let bound3 = bind_auto_for_tests(
        Ipv4Addr::LOCALHOST,
        0..=0,
        AddressPolicy::loopback_for_tests(),
    )
    .expect("bind3");
    let addr3 = bound3.local_addr;
    let wall_clock_dyn: Arc<dyn crate::pairing::WallClock> = wall_clock.clone();
    let store3 = Arc::new(crate::pairing::SqliteTrustedPairingStore::with_clock(
        Arc::clone(&source_db),
        wall_clock_dyn,
        7,
    ));
    let (session3, code3) = SessionManager::new_with_pairing_store(
        SessionConfig::default(),
        mono_clock.clone(),
        SharePermissions {
            positions: true,
            bookmarks: true,
        },
        snapshot_books,
        store3,
    )
    .expect("session3");
    let session3 = Arc::new(session3);
    let api3 = Arc::new(SqliteSourceApiHandler::new(Arc::clone(&source_db)));
    let handler3 = Arc::new(LanHttpHandler::new(
        addr3,
        Arc::clone(&session3),
        api3,
        HttpServerConfig::default(),
    ));
    let mut handle3 = LanListener::start(
        bound3,
        PeerPolicy::loopback_for_tests(),
        Arc::new(LoopbackInterfaceProvider),
        Arc::new(TokioMonotonicClock),
        ListenerConfig::default(),
        handler3,
    );
    session3.attach_listener(handle3.control());

    // Expire the session's pairing code clock while listener socket is still open.
    *mono_clock.0.lock().expect("clock lock") +=
        crate::listener::DEFAULT_CODE_EXPIRY + Duration::from_secs(1);

    let client3 =
        LanClient::from_addr_for_tests(addr3, LanClientConfig::default()).expect("client3");
    let hello_expired = client3
        .hello(&CancelToken::never())
        .await
        .expect("hello while expired");
    assert_eq!(hello_expired.session_state, Some(HelloSessionState::Off));
    assert!(hello_expired.reconnect_challenge.is_none());
    let expired_err = client3
        .pair_authenticated_from_hello(
            &hello_expired,
            code3.expose(),
            "recv-expired-test",
            &key_b,
            &CancelToken::never(),
        )
        .await
        .expect_err("expired source must report lan_auth_expired, not incompatible");
    assert_eq!(expired_err.code(), "lan_auth_expired");
    assert_eq!(
        hello_expired
            .ensure_v2_listening()
            .expect_err("reconnect path must also report expired")
            .code(),
        "lan_auth_expired"
    );

    handle3.stop();
    handle3.wait_stopped().await;
}

#[tokio::test]
async fn both_upgrade_orders_detect_v1_v2_incompatibility_before_code_submission_244() {
    let temp = TempDir::new("upgrade-orders");
    let source_db_path = temp.path().join("source-upgrade.db");
    let book_path = temp.path().join("book.txt");
    std::fs::write(&book_path, b"Upgrade order book.\n").expect("write book");
    let snapshot_books = {
        let db = Database::open(&source_db_path).expect("open source db");
        let doc = db.register_document(&book_path).expect("register");
        vec![SnapshotBook {
            document_id: doc.id,
            snapshot_file_hash: doc.file_hash,
        }]
    };
    let t0 = 1_790_000_000_000i64;
    let wall_clock = Arc::new(ManualWallClock::new(t0));
    let source_db = Arc::new(Mutex::new(
        Database::open(&source_db_path).expect("open source db"),
    ));

    // Order A: Old v1 receiver (`minProtocol > 1 || protocol < 1`) -> New v2 desktop source.
    // The new v2 source advertises `protocol = 2, minProtocol = 2` on `GET /v1/hello`
    // (accepting `X-SynapseRead-Protocol: 1`), so an old v1 receiver immediately detects
    // version incompatibility BEFORE submitting any pairing code.
    let (v2_addr, _v2_code, _v2_session, mut v2_handle) = start_trusted_share_server(
        Arc::clone(&source_db),
        Arc::clone(&wall_clock),
        snapshot_books.clone(),
    )
    .await;
    let client_to_v2 =
        LanClient::from_addr_for_tests(v2_addr, LanClientConfig::default()).expect("client");
    let v2_hello = client_to_v2
        .hello(&CancelToken::never())
        .await
        .expect("v2 hello reachable over X-SynapseRead-Protocol: 1");
    assert_eq!(v2_hello.protocol, 2);
    assert_eq!(v2_hello.min_protocol, 2);
    // Exact check performed by released v1 `LanClient::hello` (PROTOCOL_VERSION = 1):
    let v1_receiver_rejects = v2_hello.min_protocol > crate::http::PROTOCOL_VERSION
        || v2_hello.protocol < crate::http::PROTOCOL_VERSION;
    assert!(
        v1_receiver_rejects,
        "old v1 receiver must reject new v2 source at /v1/hello before submitting a code"
    );
    v2_handle.stop();
    v2_handle.wait_stopped().await;

    // Order B: New v2 receiver -> Old v1 source (`protocol = 1, minProtocol = 1`).
    // New v2 receiver immediately fails with `lan_protocol_incompatible` for BOTH
    // code-based pairing and code-free reconnect without sending any pairing code.
    let clock = Arc::new(TokioMonotonicClock);
    let (v1_session, v1_code) = SessionManager::new(
        SessionConfig::default(),
        clock.clone(),
        SharePermissions {
            positions: true,
            bookmarks: true,
        },
        snapshot_books,
    )
    .expect("v1 session");
    let v1_session = Arc::new(v1_session);
    let api = Arc::new(SqliteSourceApiHandler::new(source_db));
    let bound = bind_auto_for_tests(
        Ipv4Addr::LOCALHOST,
        0..=0,
        AddressPolicy::loopback_for_tests(),
    )
    .expect("bind v1");
    let v1_addr = bound.local_addr;
    let handler = Arc::new(LanHttpHandler::new(
        v1_addr,
        Arc::clone(&v1_session),
        api,
        HttpServerConfig::default(),
    ));
    let mut v1_handle = LanListener::start(
        bound,
        PeerPolicy::loopback_for_tests(),
        Arc::new(LoopbackInterfaceProvider),
        clock,
        ListenerConfig::default(),
        handler,
    );
    v1_session.attach_listener(v1_handle.control());

    let client_to_v1 =
        LanClient::from_addr_for_tests(v1_addr, LanClientConfig::default()).expect("client");
    let v1_hello = client_to_v1
        .hello(&CancelToken::never())
        .await
        .expect("v1 hello");
    assert_eq!(v1_hello.protocol, 1);
    assert_eq!(v1_hello.min_protocol, 1);

    let key = crate::pairing::DeviceSigningKey::generate().expect("key");
    let pair_err = client_to_v1
        .pair_authenticated_from_hello(
            &v1_hello,
            v1_code.expose(),
            "recv-v2-to-v1",
            &key,
            &CancelToken::never(),
        )
        .await
        .expect_err("new v2 receiver must reject old v1 source");
    assert_eq!(pair_err.code(), "lan_protocol_incompatible");
    assert_eq!(
        v1_hello
            .ensure_v2_listening()
            .expect_err("new v2 reconnect must also reject old v1 source")
            .code(),
        "lan_protocol_incompatible"
    );

    v1_handle.stop();
    v1_handle.wait_stopped().await;
}

/// Finding 4 (#234): if a local document A is detached via `open_as_new_document`
/// (with another file B now at A's path) between LAN receiver verification and
/// metadata commit, `verify_lan_target_in_tx` rejects position, bookmarks, and
/// Recent restore with `NotFound("document_file")`, leaving A untouched and
/// reporting `MissingFile`.
#[tokio::test]
async fn lan_receiver_blocks_position_bookmarks_and_restore_when_target_detached_before_commit_234()
{
    let source = PeerNode::new("lan-detach-src");
    let receiver = PeerNode::new("lan-detach-rx");

    let book_a_bytes = b"Alpha chapter one.\nAlpha chapter two.\n";
    let book_b_bytes = b"Beta completely different document.\n";

    let src_path = source.files_dir.join("paper.txt");
    let rx_path = receiver.files_dir.join("paper.txt");
    std::fs::write(&src_path, book_a_bytes).expect("write src");
    std::fs::write(&rx_path, book_a_bytes).expect("write rx");

    let src_doc = source.register(&src_path);
    {
        let mut db = source.db.lock().expect("lock");
        db.update_document_cursor(
            &src_doc.id,
            &AnchorLocation::Txt {
                start_byte_offset: 0,
                end_byte_offset: 5,
                line_index: 0,
            },
            Some(0.45),
        )
        .expect("cursor");
        db.create_bookmark(&CreateBookmarkInput {
            document_id: src_doc.id.clone(),
            anchor: AnchorLocation::Txt {
                start_byte_offset: 0,
                end_byte_offset: 5,
                line_index: 0,
            },
            label: Some("Source bookmark".into()),
            expected_file_hash: Some(src_doc.file_hash.clone()),
        })
        .expect("bookmark");
    }

    let rx_doc = receiver.register(&rx_path);
    {
        let db = receiver.db.lock().expect("lock");
        db.hide_document_from_recent(&rx_doc.id).expect("hide rx");
    }

    let mut server = RunningSource::start(
        Arc::clone(&source.db),
        SharePermissions {
            positions: true,
            bookmarks: true,
        },
        vec![SnapshotBook {
            document_id: src_doc.id.clone(),
            snapshot_file_hash: src_doc.file_hash.clone(),
        }],
        None,
    );
    let paired = server.pair_receiver().await;
    let catalog = paired
        .catalog(&CancelToken::never())
        .await
        .expect("catalog");

    let mut plan = plan_import(
        &paired,
        &receiver.db,
        &catalog.books,
        &OrchestratorConfig::default(),
        &CancelToken::never(),
        |_| {},
    )
    .await
    .expect("plan");
    assert_eq!(plan.summary().books.len(), 1);
    assert_eq!(plan.summary().books[0].state, BookSyncState::AlreadyPresent);

    let decisions = vec![BookImportDecision {
        book_id: src_doc.file_hash.clone(),
        import_file: false,
        restore_to_recent: true,
        import_position: true,
        import_bookmarks: true,
        selected_bookmark_indices: None,
        override_position_conflict: false,
    }];

    // Deterministically overwrite `rx_path` with B and detach A via `open_as_new_document`
    // AFTER receiver verification and BEFORE position/bookmark/restore commits.
    let rx_db_for_hook = Arc::clone(&receiver.db);
    let rx_path_for_hook = rx_path.clone();
    let hooks = ExecuteTestHooks {
        before_metadata_writes: Some(Arc::new(move |_hash, doc_id| {
            std::fs::write(&rx_path_for_hook, book_b_bytes).expect("overwrite with B");
            let mut rx = rx_db_for_hook.lock().expect("lock");
            let opened = rx
                .open_as_new_document(doc_id)
                .expect("detach A and open B as new");
            assert!(opened.detached_document.path_detached_at.is_some());
        })),
        ..ExecuteTestHooks::default()
    };

    let report = execute_import_with_test_hooks(
        &paired,
        &receiver.db,
        &receiver.library,
        &mut plan,
        &decisions,
        &OrchestratorConfig::default(),
        &CancelToken::never(),
        &DefaultStageFactory,
        &hooks,
        |_| {},
        |_| {},
    )
    .await;

    assert_eq!(report.books.len(), 1);
    let book_res = &report.books[0];
    assert_eq!(book_res.state, BookSyncState::MissingFile);
    assert!(!book_res.restored_to_recent);
    assert!(matches!(
        book_res.position,
        ComponentOutcome::Blocked { .. }
    ));
    assert!(matches!(
        book_res.bookmarks,
        ComponentOutcome::Blocked { .. }
    ));
    assert!(matches!(
        book_res.restore_to_recent,
        Some(ComponentOutcome::Blocked { .. })
    ));

    // Assert none of position, bookmarks, or Recent visibility were written onto A.
    {
        let rx_guard = receiver.db.lock().expect("lock");
        let after_a = rx_guard.get_document(&rx_doc.id).expect("rx doc A");
        assert!(after_a.path_detached_at.is_some());
        assert!(after_a.hidden_from_recent_at.is_some());
        assert_eq!(after_a.last_cursor_anchor, None);
        assert_eq!(after_a.last_progress, None);
        assert!(rx_guard.list_bookmarks().expect("bookmarks").is_empty());
    }

    server._listener.stop();
    server._listener.wait_stopped().await;
}
