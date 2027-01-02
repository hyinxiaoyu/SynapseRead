//! Drives the real commands through Tauri's IPC layer on the mock runtime.
//!
//! The JSON here is written exactly as `src/lib/backend/tauriBackend.ts` sends
//! it, so a renamed argument or changed field casing fails these tests. Unit
//! tests in `synapse-core` cannot see that class of bug.

use serde_json::{Value, json};
use tauri::ipc::{CallbackFn, InvokeBody};
use tauri::test::{
    INVOKE_KEY, MockRuntime, get_ipc_response, mock_builder, mock_context, noop_assets,
};
use tauri::webview::InvokeRequest;
use tauri::{App, Manager, WebviewWindow, WebviewWindowBuilder};

use crate::access::{
    DOCUMENTS_DROPPED_EVENT, grant_all, next_drop_batch_seq, register_and_grant,
    register_and_grant_with_hasher, register_dropped_paths, register_dropped_paths_with_seq,
    relink_and_grant, relink_and_grant_with_hasher,
};
use crate::close_flush::{CloseDecision, CloseFlushCoordinator};
use crate::commands::db::verify_document_source_with_hasher;
use crate::open_files::{
    PendingOpenFiles, dispatch_batch_with_hasher, handle_os_open_paths, urls_to_paths,
};
use crate::state::AppState;

/// Where bundled app content is served from on the mock runtime.
const LOCAL_ORIGIN: &str = if cfg!(any(windows, target_os = "android")) {
    "http://tauri.localhost"
} else {
    "tauri://localhost"
};

struct Harness {
    app: App<MockRuntime>,
    window: WebviewWindow<MockRuntime>,
    dir: tempfile::TempDir,
}

impl Harness {
    fn new() -> Self {
        Self::in_dir(tempfile::tempdir().unwrap())
    }

    /// Opens the app over `dir`'s database, as a later launch would.
    fn in_dir(dir: tempfile::TempDir) -> Self {
        Self::in_dir_with_lan(dir, crate::commands::lan::LanState::new())
    }

    fn in_dir_with_lan(dir: tempfile::TempDir, lan: crate::commands::lan::LanState) -> Self {
        let state = AppState::open_with_lan(&dir.path().join("test.sqlite3"), lan).unwrap();
        let app = crate::with_commands(mock_builder())
            .manage(state)
            .manage(CloseFlushCoordinator::default())
            .manage(PendingOpenFiles::default())
            .build(mock_context(noop_assets()))
            .unwrap();
        let window = WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        Self { app, window, dir }
    }

    fn call(&self, cmd: &str, args: Value) -> Result<Value, Value> {
        self.call_from(LOCAL_ORIGIN, cmd, args)
    }

    fn call_from(&self, origin: &str, cmd: &str, args: Value) -> Result<Value, Value> {
        get_ipc_response(
            &self.window,
            InvokeRequest {
                cmd: cmd.into(),
                callback: CallbackFn(0),
                error: CallbackFn(1),
                url: origin.parse().unwrap(),
                body: InvokeBody::Json(args),
                headers: Default::default(),
                invoke_key: INVOKE_KEY.to_string(),
            },
        )
        .map(|body| body.deserialize::<Value>().unwrap())
    }

    fn ok(&self, cmd: &str, args: Value) -> Value {
        self.call(cmd, args)
            .unwrap_or_else(|error| panic!("{cmd} failed: {error}"))
    }

    fn register(&self, name: &str, content: &str) -> Value {
        let path = self.dir.path().join(name);
        std::fs::write(&path, content).unwrap();
        // `pick_document` needs a native dialog; this is what it does with the result.
        let document = register_and_grant(self.app.handle(), &path).unwrap();
        serde_json::to_value(document).unwrap()
    }

    fn asset_allowed(&self, path: &std::path::Path) -> bool {
        self.app.asset_protocol_scope().is_allowed(path)
    }

    fn excerpt(&self, document: &Value, notebook: &Value, parent: Option<&Value>) -> Value {
        self.ok(
            "create_excerpt",
            json!({ "input": {
                "documentId": document["id"],
                "notebookId": notebook["id"],
                "anchor": { "format": "txt", "startByteOffset": 0, "endByteOffset": 5, "lineIndex": 0 },
                "excerptText": "hello",
                "excerptImagePng": null,
                "color": "#fde047",
                "parentNodeId": parent.map(|node| node["id"].clone()),
                "posX": 1.5,
                "posY": 2.5,
            }}),
        )
    }
}

#[test]
fn documents_round_trip() {
    let h = Harness::new();
    let document = h.register("book.txt", "hello world");
    assert_eq!(document["title"], "book");
    assert_eq!(document["format"], "txt");
    assert_eq!(document["encoding"], "utf-8");
    assert_eq!(document["lastCursorAnchor"], Value::Null);

    let anchor =
        json!({ "format": "txt", "startByteOffset": 0, "endByteOffset": 5, "lineIndex": 0 });
    h.ok(
        "update_document_cursor",
        json!({ "documentId": document["id"], "anchor": anchor }),
    );
    let listed = h.ok("list_documents", json!({}));
    assert_eq!(listed[0]["lastCursorAnchor"], anchor);
    // Without a measured fraction the list shows no percentage.
    assert_eq!(listed[0]["lastProgress"], Value::Null);

    h.ok(
        "update_document_cursor",
        json!({ "documentId": document["id"], "anchor": anchor, "progress": 0.375 }),
    );
    let listed = h.ok("list_documents", json!({}));
    assert_eq!(listed[0]["lastProgress"], 0.375);

    let error = h
        .call(
            "update_document_cursor",
            json!({ "documentId": document["id"], "anchor": anchor, "progress": 1.5 }),
        )
        .unwrap_err();
    assert_eq!(error["code"], "invalid_progress");
}

#[test]
fn excerpt_flow_round_trips_through_every_graph_command() {
    let h = Harness::new();
    let document = h.register("book.txt", "hello world");
    let notebook = h.ok("create_notebook", json!({ "title": "Study" }));
    assert_eq!(h.ok("list_notebooks", json!({}))[0]["id"], notebook["id"]);

    let root = h.excerpt(&document, &notebook, None);
    assert_eq!(root["card"]["title"], "hello");
    assert_eq!(root["node"]["posX"], 1.5);
    assert_eq!(root["node"]["isCollapsed"], false);
    assert_eq!(root["edge"], Value::Null);

    let child = h.excerpt(&document, &notebook, Some(&root["node"]));
    assert_eq!(child["edge"]["sourceNodeId"], root["node"]["id"]);

    let card = h.ok(
        "update_card",
        json!({
            "cardId": root["card"]["id"],
            "patch": { "title": null, "markdownNotes": "note", "tags": ["a"] },
        }),
    );
    assert_eq!(card["markdownNotes"], "note");
    assert_eq!(card["tags"], json!(["a"]));
    assert_eq!(card["annotationIds"][0], root["annotation"]["id"]);

    h.ok(
        "update_node_layout",
        json!({
            "nodeId": root["node"]["id"],
            "patch": { "posX": 9.0, "posY": 8.0, "isCollapsed": true },
        }),
    );
    let viewport = json!({ "x": 1.0, "y": 2.0, "zoom": 0.5 });
    h.ok(
        "save_notebook_viewport",
        json!({ "notebookId": notebook["id"], "viewport": viewport }),
    );

    // Cross-link in the direction not already taken by the parent edge.
    let link = h.ok(
        "create_edge",
        json!({
            "notebookId": notebook["id"],
            "sourceNodeId": child["node"]["id"],
            "targetNodeId": root["node"]["id"],
            "label": "see also",
        }),
    );
    assert_eq!(link["label"], "see also");

    let graph = h.ok(
        "load_notebook_graph",
        json!({ "notebookId": notebook["id"] }),
    );
    assert_eq!(graph["notebook"]["viewport"], viewport);
    assert_eq!(graph["annotations"].as_array().unwrap().len(), 2);
    assert_eq!(graph["cards"].as_array().unwrap().len(), 2);
    assert_eq!(graph["nodes"][0]["posX"], 9.0);
    assert_eq!(graph["nodes"][0]["isCollapsed"], true);
    assert_eq!(graph["edges"].as_array().unwrap().len(), 2);

    let deleted = h.ok("delete_edge", json!({ "edgeId": link["id"] }));
    assert_eq!(deleted["edgeId"], link["id"]);
    assert_eq!(deleted["unnestedNodeId"], Value::Null);
    let graph = h.ok(
        "load_notebook_graph",
        json!({ "notebookId": notebook["id"] }),
    );
    assert_eq!(graph["edges"].as_array().unwrap().len(), 1);
}

#[test]
fn errors_reach_the_frontend_as_code_and_message() {
    let h = Harness::new();
    let error = h
        .call("load_notebook_graph", json!({ "notebookId": "missing" }))
        .unwrap_err();
    assert_eq!(error["code"], "not_found");
    assert!(error["message"].as_str().unwrap().contains("missing"));
}

#[test]
fn read_text_stream_reports_chunk_count() {
    let h = Harness::new();
    let document = h.register("note.txt", "héllo\nwörld");
    // A frontend `Channel` serializes to this form.
    let delivered = h.ok(
        "read_text_stream",
        json!({ "documentId": document["id"], "encoding": null, "onChunk": "__CHANNEL__:1" }),
    );
    assert_eq!(delivered, 1);
}

#[test]
fn read_text_stream_rejects_unsupported_encoding() {
    let h = Harness::new();
    let document = h.register("note.txt", "data");
    let error = h
        .call(
            "read_text_stream",
            json!({ "documentId": document["id"], "encoding": "gbk", "onChunk": "__CHANNEL__:1" }),
        )
        .unwrap_err();
    assert_eq!(error["code"], "unsupported_encoding");
}

#[test]
fn read_text_stream_reads_only_registered_documents() {
    let h = Harness::new();
    let secret = h.dir.path().join("secret.txt");
    std::fs::write(&secret, "private").unwrap();

    // A path is not an id, even for a file that exists.
    let error = h
        .call(
            "read_text_stream",
            json!({ "documentId": secret, "encoding": null, "onChunk": "__CHANNEL__:1" }),
        )
        .unwrap_err();
    assert_eq!(error["code"], "not_found");

    // The M1 argument is gone, so an old-style call cannot be satisfied.
    assert!(
        h.call(
            "read_text_stream",
            json!({ "path": secret, "encoding": null, "onChunk": "__CHANNEL__:1" }),
        )
        .is_err()
    );
}

#[test]
fn cancel_text_stream_halts_closed_tab_stream_over_ipc() {
    let h = Harness::new();
    let large_text = "line of text\n".repeat(20_000);
    let document = h.register("large.txt", &large_text);

    // Pre-cancelling a closed tab's streamId prevents `read_text_stream` from reading chunks.
    let cancelled = h.ok("cancel_text_stream", json!({ "streamId": "tab-closed-1" }));
    assert_eq!(cancelled, false);

    let delivered = h.ok(
        "read_text_stream",
        json!({
            "documentId": document["id"],
            "encoding": null,
            "streamId": "tab-closed-1",
            "onChunk": "__CHANNEL__:1"
        }),
    );
    assert_eq!(delivered, 0);
}

#[test]
fn text_window_session_ipc_enforces_scope_encoding_cancellation_and_threshold() {
    let h = Harness::new();
    let doc = h.register("small.txt", "hello world");

    // Small files return null so callers keep using the streaming path.
    let small = h.ok(
        "open_text_window_session",
        json!({ "documentId": doc["id"], "encoding": null, "streamId": null }),
    );
    assert_eq!(small, json!(null));

    // Unregistered paths are rejected (ADR 0001).
    let secret = h.dir.path().join("unregistered.txt");
    std::fs::write(&secret, "secret").unwrap();
    let err = h
        .call(
            "open_text_window_session",
            json!({ "documentId": secret, "encoding": null, "streamId": null }),
        )
        .unwrap_err();
    assert_eq!(err["code"], "not_found");

    // Unsupported encodings still error cleanly.
    let enc_err = h
        .call(
            "open_text_window_session",
            json!({ "documentId": doc["id"], "encoding": "gbk", "streamId": null }),
        )
        .unwrap_err();
    assert_eq!(enc_err["code"], "unsupported_encoding");

    // Pre-cancelled streamId cancels before indexing.
    h.ok(
        "cancel_text_stream",
        json!({ "streamId": "win-cancelled-1" }),
    );
    let cancel_err = h
        .call(
            "open_text_window_session",
            json!({ "documentId": doc["id"], "encoding": null, "streamId": "win-cancelled-1" }),
        )
        .unwrap_err();
    assert_eq!(cancel_err["code"], "stream_cancelled");

    // Unknown session id returns not_found on read/resolve/search/slice, and false on close.
    for (cmd, args) in [
        (
            "read_text_window",
            json!({ "sessionId": "missing", "startRow": 0, "rowCount": 10 }),
        ),
        (
            "resolve_text_window_offset",
            json!({ "sessionId": "missing", "byteOffset": 0 }),
        ),
        (
            "read_text_window_slice",
            json!({ "sessionId": "missing", "startByte": 0, "endByte": 5 }),
        ),
        (
            "search_text_window",
            json!({
                "sessionId": "missing",
                "query": "hello",
                "caseSensitive": false,
                "wholeWord": false,
                "matchDiacritics": false,
                "maxMatches": null,
                "searchId": null
            }),
        ),
    ] {
        let missing_err = h.call(cmd, args).unwrap_err();
        assert_eq!(missing_err["code"], "not_found", "{cmd}");
    }
    assert_eq!(
        h.ok(
            "close_text_window_session",
            json!({ "sessionId": "missing" })
        ),
        json!(false)
    );
}

#[test]
fn text_window_ipc_handles_byte_slice_diacritics_and_source_replacement() {
    let h = Harness::new();
    let path = h.dir.path().join("huge.txt");
    let mut bytes = Vec::new();
    bytes.push(0xFF);
    bytes.extend_from_slice("ABC\nA café and inter-\nnational.\n".as_bytes());
    bytes.resize(33 * 1024 * 1024, b'x');
    std::fs::write(&path, &bytes).unwrap();
    let doc = serde_json::to_value(register_and_grant(h.app.handle(), &path).unwrap()).unwrap();

    let session = h.ok(
        "open_text_window_session",
        json!({ "documentId": doc["id"], "encoding": null, "streamId": null }),
    );
    let session_id = session["sessionId"].as_str().unwrap().to_owned();

    // SourceSpan-mapped byte slice skips 0xFF at byte 0.
    assert_eq!(
        h.ok(
            "read_text_window_slice",
            json!({ "sessionId": &session_id, "startByte": 1, "endByte": 4 }),
        ),
        json!("ABC")
    );

    // Search respects matchDiacritics and cross-line hyphenation.
    let folded_cafe = h.ok(
        "search_text_window",
        json!({
            "sessionId": &session_id,
            "query": "cafe",
            "caseSensitive": false,
            "wholeWord": true,
            "matchDiacritics": false,
            "maxMatches": null,
            "searchId": null
        }),
    );
    assert_eq!(folded_cafe["matches"].as_array().unwrap().len(), 1);
    assert_eq!(folded_cafe["matches"][0]["matchText"], "café");

    let strict_cafe = h.ok(
        "search_text_window",
        json!({
            "sessionId": &session_id,
            "query": "cafe",
            "caseSensitive": false,
            "wholeWord": true,
            "matchDiacritics": true,
            "maxMatches": null,
            "searchId": null
        }),
    );
    assert_eq!(strict_cafe["matches"].as_array().unwrap().len(), 0);

    let intl = h.ok(
        "search_text_window",
        json!({
            "sessionId": &session_id,
            "query": "international",
            "caseSensitive": false,
            "wholeWord": true,
            "matchDiacritics": false,
            "maxMatches": null,
            "searchId": null
        }),
    );
    assert_eq!(intl["matches"].as_array().unwrap().len(), 1);

    // Atomic rename replaces the file on disk -> old session rejects all operations with source_changed.
    let replacement = h.dir.path().join("replacement.txt");
    let mut next_bytes = b"REPLACED CONTENT\n".to_vec();
    next_bytes.resize(33 * 1024 * 1024, b'y');
    std::fs::write(&replacement, &next_bytes).unwrap();
    std::fs::rename(&replacement, &path).unwrap();

    for (cmd, args) in [
        (
            "read_text_window",
            json!({ "sessionId": &session_id, "startRow": 0, "rowCount": 5 }),
        ),
        (
            "resolve_text_window_offset",
            json!({ "sessionId": &session_id, "byteOffset": 4 }),
        ),
        (
            "read_text_window_slice",
            json!({ "sessionId": &session_id, "startByte": 1, "endByte": 4 }),
        ),
        (
            "search_text_window",
            json!({
                "sessionId": &session_id,
                "query": "REPLACED",
                "caseSensitive": false,
                "wholeWord": false,
                "matchDiacritics": false,
                "maxMatches": null,
                "searchId": null
            }),
        ),
    ] {
        let err = h.call(cmd, args).unwrap_err();
        assert_eq!(err["code"], "source_changed", "{cmd}");
    }

    // Opening a new session before relinking also rejects with source_changed.
    let reopen_err = h
        .call(
            "open_text_window_session",
            json!({ "documentId": doc["id"], "encoding": null, "streamId": null }),
        )
        .unwrap_err();
    assert_eq!(reopen_err["code"], "source_changed");
}

#[test]
fn the_webview_cannot_register_a_path() {
    let h = Harness::new();
    let secret = h.dir.path().join("secret.txt");
    std::fs::write(&secret, "private").unwrap();
    assert!(
        h.call("register_document", json!({ "path": secret }))
            .is_err()
    );
    assert_eq!(h.ok("list_documents", json!({})), json!([]));
    assert!(!h.asset_allowed(&secret));
}

#[test]
fn asset_scope_is_exactly_the_registered_documents() {
    let h = Harness::new();
    h.register("book.pdf", "pdf bytes");
    let sibling = h.dir.path().join("sibling.pdf");
    std::fs::write(&sibling, "other").unwrap();

    assert!(h.asset_allowed(&h.dir.path().join("book.pdf")));
    assert!(!h.asset_allowed(&sibling));
    assert!(!h.asset_allowed(&h.dir.path().join("test.sqlite3")));
}

#[test]
fn dropped_paths_register_supported_files_and_report_errors() {
    let h = Harness::new();
    let pdf = h.dir.path().join("dropped.pdf");
    let txt = h.dir.path().join("notes.txt");
    let docx = h.dir.path().join("Thesis draft.docx");
    let jpg = h.dir.path().join("Scan.jpg");
    let folder = h.dir.path().join("Course readings");
    std::fs::write(&pdf, "pdf bytes").unwrap();
    std::fs::write(&txt, "plain text").unwrap();
    std::fs::write(&docx, "docx bytes").unwrap();
    std::fs::write(&jpg, "jpg bytes").unwrap();
    std::fs::create_dir(&folder).unwrap();

    let payload = serde_json::to_value(register_dropped_paths(
        h.app.handle(),
        &[
            pdf.clone(),
            docx.clone(),
            folder.clone(),
            jpg.clone(),
            txt.clone(),
        ],
    ))
    .unwrap();

    let documents = payload["documents"].as_array().unwrap();
    assert_eq!(documents.len(), 2);
    assert_eq!(documents[0]["title"], "dropped");
    assert_eq!(documents[1]["title"], "notes");

    let errors = payload["errors"].as_array().unwrap();
    assert_eq!(errors.len(), 3);
    assert_eq!(errors[0]["fileName"], "Thesis draft.docx");
    assert_eq!(errors[0]["code"], "unsupported_format");
    assert_eq!(errors[1]["fileName"], "Course readings");
    assert_eq!(errors[1]["code"], "is_directory");
    assert_eq!(errors[2]["fileName"], "Scan.jpg");
    assert_eq!(errors[2]["code"], "unsupported_format");
    let first_seq = payload["batchSeq"].as_u64().unwrap();
    assert!(first_seq > 0);

    // Pre-allocated sequence numbers increase monotonically and survive out-of-order execution.
    let earlier_seq = next_drop_batch_seq();
    let later_seq = next_drop_batch_seq();
    assert!(later_seq > earlier_seq);
    assert!(earlier_seq > first_seq);
    let later_payload = serde_json::to_value(register_dropped_paths_with_seq(
        h.app.handle(),
        std::slice::from_ref(&docx),
        Some(later_seq),
    ))
    .unwrap();
    let earlier_payload = serde_json::to_value(register_dropped_paths_with_seq(
        h.app.handle(),
        std::slice::from_ref(&txt),
        Some(earlier_seq),
    ))
    .unwrap();
    assert_eq!(later_payload["batchSeq"], later_seq);
    assert_eq!(earlier_payload["batchSeq"], earlier_seq);

    assert!(h.asset_allowed(&pdf));
    assert!(h.asset_allowed(&txt));
    assert!(!h.asset_allowed(&docx));
    assert!(!h.asset_allowed(&jpg));
    assert!(!h.asset_allowed(&folder));
    assert_eq!(
        h.ok("list_documents", json!({})).as_array().unwrap().len(),
        2
    );
}

#[test]
fn asset_grants_treat_paths_as_literals() {
    let h = Harness::new();
    let hidden = h.dir.path().join(".hidden");
    std::fs::create_dir(&hidden).unwrap();
    let wildcard = hidden.join(if cfg!(windows) { "[a].pdf" } else { "[a]*.pdf" });
    std::fs::write(&wildcard, "wild").unwrap();
    let matched_by_glob = hidden.join(if cfg!(windows) {
        "a.pdf"
    } else {
        "a-other.pdf"
    });
    std::fs::write(&matched_by_glob, "other").unwrap();
    let unicode = h.dir.path().join("汉字 notes.txt");
    std::fs::write(&unicode, "text").unwrap();

    register_and_grant(h.app.handle(), &wildcard).unwrap();
    register_and_grant(h.app.handle(), &unicode).unwrap();

    assert!(
        h.asset_allowed(&wildcard),
        "dot directories must still load"
    );
    assert!(h.asset_allowed(&unicode));
    assert!(!h.asset_allowed(&matched_by_glob), "a grant is not a glob");
}

#[test]
fn asset_scope_is_rebuilt_from_the_database_on_the_next_launch() {
    let first = Harness::new();
    first.register("book.pdf", "pdf bytes");
    let Harness { dir, app, .. } = first;
    drop(app);

    let next = Harness::in_dir(dir);
    let book = next.dir.path().join("book.pdf");
    assert!(!next.asset_allowed(&book), "scopes do not persist");

    grant_all(next.app.handle(), &next.app.state::<AppState>()).unwrap();
    assert!(next.asset_allowed(&book));
}

const PNG_BASE64: &str = "iVBORw0KGgo=";

impl Harness {
    fn capture(&self, document: &Value, notebook: &Value, extra: Value) -> Result<Value, Value> {
        let mut input = json!({
            "documentId": document["id"],
            "notebookId": notebook["id"],
            "anchor": { "format": "pdf", "pageIndex": 0,
                "rects": [{ "x": 0.1, "y": 0.1, "width": 0.5, "height": 0.5 }] },
            "excerptText": null,
            "excerptImagePng": PNG_BASE64,
            "color": "#fde047",
            "parentNodeId": null,
            "posX": 0.0,
            "posY": 0.0,
        });
        input
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        self.call("create_excerpt", json!({ "input": input }))
    }
}

#[test]
fn a_capture_round_trips_and_is_loadable() {
    let h = Harness::new();
    let document = h.register("book.pdf", "pdf bytes");
    let notebook = h.ok("create_notebook", json!({ "title": "Study" }));
    let created = h.capture(&document, &notebook, json!({})).unwrap();

    let annotation = &created["annotation"];
    let id = annotation["id"].as_str().unwrap();
    assert_eq!(annotation["excerptImagePath"], format!("captures/{id}.png"));

    let path = h.ok("capture_path", json!({ "annotationId": id }));
    let path = std::path::PathBuf::from(path.as_str().unwrap());
    assert!(path.exists());

    grant_all(h.app.handle(), &h.app.state::<AppState>()).unwrap();
    assert!(h.asset_allowed(&path));
    // The grant covers captures only, not the data directory they sit in.
    assert!(!h.asset_allowed(&h.dir.path().join("test.sqlite3")));
    let nested = path.parent().unwrap().join("nested");
    std::fs::create_dir(&nested).unwrap();
    std::fs::write(nested.join("x.png"), "x").unwrap();
    assert!(!h.asset_allowed(&nested.join("x.png")));
}

/// Undo Delete brings back the same annotation, its card link, and its capture (#97).
#[test]
fn a_deleted_capture_is_restored_with_its_card_and_image() {
    let h = Harness::new();
    let document = h.register("book.pdf", "pdf bytes");
    let notebook = h.ok("create_notebook", json!({ "title": "Study" }));
    let created = h.capture(&document, &notebook, json!({})).unwrap();
    let id = created["annotation"]["id"].clone();
    let path = h.ok("capture_path", json!({ "annotationId": id }));
    let path = std::path::PathBuf::from(path.as_str().unwrap());

    h.ok("delete_annotation", json!({ "annotationId": id }));
    let graph = h.ok(
        "load_notebook_graph",
        json!({ "notebookId": notebook["id"] }),
    );
    assert_eq!(graph["annotations"].as_array().unwrap().len(), 0);
    assert_eq!(graph["cards"][0]["annotationIds"], json!([]));
    assert!(
        path.exists(),
        "the capture outlives the delete so Undo can restore it"
    );

    let restored = h.ok("restore_annotation", json!({ "annotationId": id }));
    assert_eq!(restored["annotation"], created["annotation"]);
    assert_eq!(restored["cards"][0]["id"], created["card"]["id"]);
    assert_eq!(restored["cards"][0]["annotationIds"], json!([id]));
    assert_eq!(
        h.ok("capture_path", json!({ "annotationId": id })),
        json!(path.to_str().unwrap())
    );

    let error = h
        .call("restore_annotation", json!({ "annotationId": id }))
        .unwrap_err();
    assert_eq!(error["code"], "not_found");
}

#[test]
fn a_capture_needs_a_real_png() {
    let h = Harness::new();
    let document = h.register("book.pdf", "pdf bytes");
    let notebook = h.ok("create_notebook", json!({ "title": "Study" }));
    let error = h
        .capture(
            &document,
            &notebook,
            json!({ "excerptImagePng": "R0lGODlh" }),
        )
        .unwrap_err();
    assert_eq!(error["code"], "invalid_capture");
}

/// A webview must not be able to point an annotation at a file of its choosing.
#[test]
fn the_webview_cannot_set_a_capture_path() {
    let h = Harness::new();
    let document = h.register("book.pdf", "pdf bytes");
    let notebook = h.ok("create_notebook", json!({ "title": "Study" }));
    let created = h
        .capture(
            &document,
            &notebook,
            json!({
                "excerptImagePng": null,
                "excerptText": "text",
                "excerptImagePath": "/etc/passwd",
            }),
        )
        .unwrap();
    assert_eq!(created["annotation"]["excerptImagePath"], Value::Null);
    let id = &created["annotation"]["id"];
    assert_eq!(
        h.ok("capture_path", json!({ "annotationId": id })),
        Value::Null
    );
}

/// The CSP is compile-time configuration that no other test executes. Its values
/// come from the spike in `docs/adr/0004-pdfjs-worker-csp.md`.
#[test]
fn shipped_security_config_matches_the_decisions() {
    let config: Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
    let security = &config["app"]["security"];
    assert_eq!(security["assetProtocol"]["enable"], true);
    assert_eq!(
        security["assetProtocol"]["scope"],
        json!([]),
        "the scope is derived from the documents table, never declared"
    );

    let csp = security["csp"].as_str().unwrap();
    let directive = |name: &str| {
        csp.split(';')
            .map(str::trim)
            .find_map(|part| part.strip_prefix(name))
            .unwrap_or_else(|| panic!("CSP has no {name}"))
            .split_whitespace()
            .map(str::to_owned)
            .collect::<Vec<_>>()
    };
    let connect = directive("connect-src");
    for source in ["asset:", "http://asset.localhost"] {
        assert!(connect.iter().any(|s| s == source), "connect-src: {source}");
    }
    assert_eq!(directive("worker-src"), ["'self'"]);

    // Book scripts are refused only because no directive names a way to run them:
    // see `docs/adr/0005-epub-sandbox.md`. This must stay absent or untouched.
    assert!(
        !csp.contains("script-src") && !csp.contains("unsafe-eval"),
        "script-src falls back to default-src 'self'"
    );
    assert_eq!(directive("default-src"), ["'self'"]);
    for (name, source) in [("style-src", "blob:"), ("font-src", "blob:")] {
        assert!(
            directive(name).iter().any(|s| s == source),
            "{name}: {source}"
        );
    }

    let capability: Value =
        serde_json::from_str(include_str!("../capabilities/default.json")).unwrap();
    // Window permissions are listed one by one: the unified title bar drags the
    // window, and full screen is a toolbar command. Nothing that opens a dialog or
    // touches the filesystem: the JS dialog API widens the asset scope by itself.
    assert_eq!(
        capability["permissions"],
        json!([
            "core:default",
            "core:window:allow-start-dragging",
            "core:window:allow-set-fullscreen",
            "core:window:allow-is-fullscreen"
        ]),
        "the JS dialog API widens the asset scope by itself"
    );
}

/// Remote content must never reach the database or the filesystem.
#[test]
fn commands_are_unreachable_from_remote_origins() {
    let h = Harness::new();
    let result = h.call_from("https://example.com", "list_documents", json!({}));
    assert!(result.is_err());
}

#[test]
fn reading_preferences_round_trip_and_reject_invalid_values() {
    let h = Harness::new();
    let initial = h.ok("get_reading_preferences", json!({}));
    assert_eq!(
        initial,
        json!({
            "theme": "auto",
            "fontFamily": "original",
            "fontSize": 100,
            "lineSpacing": 1.75,
            "margins": "normal",
            "pageWidth": "standard",
            "justify": true,
            "dimImages": false,
            "epubReadingMode": "spread",
            "pageTransition": "slide",
            "scrollPageTransition": null,
            "tintPdfPages": false,
            "focusModeFullScreen": false,
            "wheelSensitivity": 3,
            "epubBilingualView": "both",
        })
    );

    let updated = json!({
        "theme": "dark",
        "fontFamily": "new-york",
        "fontSize": 125,
        "lineSpacing": 1.9,
        "margins": "wide",
        "pageWidth": "full",
        "justify": false,
        "dimImages": true,
        "epubReadingMode": "paged",
        "pageTransition": "fade",
        "scrollPageTransition": "none",
        "tintPdfPages": true,
        "focusModeFullScreen": true,
        "wheelSensitivity": 4,
        "epubBilingualView": "original",
    });
    let saved = h.ok(
        "save_reading_preferences",
        json!({ "preferences": updated }),
    );
    assert_eq!(saved, updated);
    assert_eq!(h.ok("get_reading_preferences", json!({})), updated);

    for sensitivity in 1..=5 {
        let mut with_sensitivity = updated.clone();
        with_sensitivity["wheelSensitivity"] = json!(sensitivity);
        assert_eq!(
            h.ok(
                "save_reading_preferences",
                json!({ "preferences": with_sensitivity })
            ),
            with_sensitivity
        );
        assert_eq!(h.ok("get_reading_preferences", json!({})), with_sensitivity);
    }
    for invalid_sensitivity in [0, 6] {
        let mut bad_sensitivity = updated.clone();
        bad_sensitivity["wheelSensitivity"] = json!(invalid_sensitivity);
        let error = h
            .call(
                "save_reading_preferences",
                json!({ "preferences": bad_sensitivity }),
            )
            .unwrap_err();
        assert_eq!(error["code"], "invalid_preferences");
    }

    // The newer modes survive the wire in both directions.
    for mode in ["curl", "stack"] {
        let mut with_mode = updated.clone();
        with_mode["pageTransition"] = json!(mode);
        assert_eq!(
            h.ok(
                "save_reading_preferences",
                json!({ "preferences": with_mode })
            ),
            with_mode
        );
        assert_eq!(h.ok("get_reading_preferences", json!({})), with_mode);
    }

    // Scrolling transitions accept `none`, `fade`, and `null` (follow paged),
    // while paginated-only or unknown modes are rejected on the wire.
    for mode in [json!(null), json!("none"), json!("fade")] {
        let mut with_scroll = updated.clone();
        with_scroll["scrollPageTransition"] = mode;
        assert_eq!(
            h.ok(
                "save_reading_preferences",
                json!({ "preferences": with_scroll })
            ),
            with_scroll
        );
        assert_eq!(h.ok("get_reading_preferences", json!({})), with_scroll);
    }
    for invalid_scroll in ["slide", "curl", "stack", "peel"] {
        let mut bad_scroll = updated.clone();
        bad_scroll["scrollPageTransition"] = json!(invalid_scroll);
        assert!(
            h.call(
                "save_reading_preferences",
                json!({ "preferences": bad_scroll })
            )
            .is_err()
        );
    }

    // The wire enum stays strict: an unknown mode is a rejected argument, not a
    // silently stored default. Only a stored row written by a newer build is
    // tolerated, and that leniency lives in `get_reading_preferences`.
    let mut unknown_mode = updated.clone();
    unknown_mode["pageTransition"] = json!("peel");
    assert!(
        h.call(
            "save_reading_preferences",
            json!({ "preferences": unknown_mode })
        )
        .is_err()
    );

    let mut invalid_width = updated.clone();
    invalid_width["pageWidth"] = json!("invalid");
    assert!(
        h.call(
            "save_reading_preferences",
            json!({ "preferences": invalid_width })
        )
        .is_err()
    );

    let mut legacy = updated.clone();
    legacy.as_object_mut().unwrap().remove("pageWidth");
    legacy
        .as_object_mut()
        .unwrap()
        .remove("scrollPageTransition");
    // Preferences saved before the appearance switches existed have no such
    // keys, and their absence is the off default rather than an error.
    legacy.as_object_mut().unwrap().remove("tintPdfPages");
    legacy
        .as_object_mut()
        .unwrap()
        .remove("focusModeFullScreen");
    legacy.as_object_mut().unwrap().remove("wheelSensitivity");
    legacy.as_object_mut().unwrap().remove("epubBilingualView");
    let saved_legacy = h.ok("save_reading_preferences", json!({ "preferences": legacy }));
    assert_eq!(saved_legacy["pageWidth"], "standard");
    assert_eq!(saved_legacy["scrollPageTransition"], json!(null));
    assert_eq!(saved_legacy["tintPdfPages"], false);
    assert_eq!(saved_legacy["focusModeFullScreen"], false);
    assert_eq!(saved_legacy["wheelSensitivity"], 3);
    assert_eq!(saved_legacy["epubBilingualView"], "both");

    // All three bilingual views survive the wire, unknown ones are rejected,
    // and legacy `showEpubTranslation` upgrades cleanly (#286).
    for view in ["both", "original", "translation"] {
        let mut with_view = updated.clone();
        with_view["epubBilingualView"] = json!(view);
        assert_eq!(
            h.ok(
                "save_reading_preferences",
                json!({ "preferences": with_view })
            ),
            with_view
        );
        assert_eq!(h.ok("get_reading_preferences", json!({})), with_view);
    }
    let mut bad_view = updated.clone();
    bad_view["epubBilingualView"] = json!("split");
    assert!(
        h.call(
            "save_reading_preferences",
            json!({ "preferences": bad_view })
        )
        .is_err()
    );
    let mut legacy_hidden = updated.clone();
    legacy_hidden
        .as_object_mut()
        .unwrap()
        .remove("epubBilingualView");
    legacy_hidden["showEpubTranslation"] = json!(false);
    let upgraded = h.ok(
        "save_reading_preferences",
        json!({ "preferences": legacy_hidden }),
    );
    assert_eq!(upgraded["epubBilingualView"], "original");
    assert!(upgraded.get("showEpubTranslation").is_none());

    let bad = h
        .call(
            "save_reading_preferences",
            json!({
                "preferences": {
                    "theme": "dark",
                    "fontFamily": "sf-pro",
                    "fontSize": 40,
                    "lineSpacing": 1.9,
                    "margins": "wide",
                    "pageWidth": "full",
                    "justify": true,
                    "dimImages": false,
                    "epubReadingMode": "paged",
                    "pageTransition": "none",
                }
            }),
        )
        .unwrap_err();
    assert_eq!(bad["code"], "invalid_preferences");
}

#[test]
fn pdf_layout_round_trips_is_inherited_and_persists_across_relaunch() {
    let h = Harness::new();
    let first = h.register("first.pdf", "first pdf bytes");
    let fresh = h.register("fresh.pdf", "fresh pdf bytes");
    let text = h.register("notes.txt", "plain text");
    let default_layout = json!({
        "displayMode": "continuous",
        "zoomMode": "fit-width",
        "scale": 1.0,
        "rotation": 0,
        "coverPageAlone": false,
    });
    assert_eq!(
        h.ok("get_pdf_layout", json!({ "documentId": first["id"] })),
        default_layout
    );

    let layout = json!({
        "displayMode": "two-page",
        "zoomMode": "custom",
        "scale": 1.75,
        "rotation": 90,
        "coverPageAlone": true,
    });
    let saved = h.ok(
        "save_pdf_layout",
        json!({ "documentId": first["id"], "layout": layout }),
    );
    assert_eq!(saved, layout);
    assert_eq!(
        h.ok("get_pdf_layout", json!({ "documentId": first["id"] })),
        layout
    );
    // A PDF with no layout of its own takes the last display and zoom, not the
    // rotation or cover page.
    let inherited = json!({
        "displayMode": "two-page",
        "zoomMode": "custom",
        "scale": 1.75,
        "rotation": 0,
        "coverPageAlone": false,
    });
    assert_eq!(
        h.ok("get_pdf_layout", json!({ "documentId": fresh["id"] })),
        inherited
    );
    // That first read pins it: a later change to another PDF leaves it alone.
    let mut continuous = layout.clone();
    continuous["displayMode"] = json!("continuous");
    h.ok(
        "save_pdf_layout",
        json!({ "documentId": first["id"], "layout": continuous }),
    );
    assert_eq!(
        h.ok("get_pdf_layout", json!({ "documentId": fresh["id"] })),
        inherited
    );
    h.ok(
        "save_pdf_layout",
        json!({ "documentId": first["id"], "layout": layout }),
    );

    let rejected = |document: &Value, layout: Value| {
        h.call(
            "save_pdf_layout",
            json!({ "documentId": document["id"], "layout": layout }),
        )
        .unwrap_err()
    };
    let mut tilted = layout.clone();
    tilted["rotation"] = json!(45);
    assert_eq!(rejected(&first, tilted)["code"], "invalid_layout");
    let mut huge = layout.clone();
    huge["scale"] = json!(9);
    assert_eq!(rejected(&first, huge)["code"], "invalid_layout");
    assert_eq!(rejected(&text, layout.clone())["code"], "invalid_layout");
    // The layout travels whole, and the wire enums are strict.
    let mut partial = layout.clone();
    partial.as_object_mut().unwrap().remove("coverPageAlone");
    let mut unknown = layout.clone();
    unknown["displayMode"] = json!("spread");
    for malformed in [partial, unknown] {
        assert!(
            h.call(
                "save_pdf_layout",
                json!({ "documentId": first["id"], "layout": malformed }),
            )
            .is_err()
        );
    }
    assert_eq!(
        h.call("get_pdf_layout", json!({ "documentId": "missing" }))
            .unwrap_err()["code"],
        "not_found"
    );

    // The next launch reads the same layout from the database.
    let Harness { dir, app, .. } = h;
    drop(app);
    let next = Harness::in_dir(dir);
    assert_eq!(
        next.ok("get_pdf_layout", json!({ "documentId": first["id"] })),
        layout
    );
    assert_eq!(
        next.ok("get_pdf_layout", json!({ "documentId": fresh["id"] })),
        inherited
    );
}

#[test]
fn bookmarks_round_trip_deduplicate_and_persist_across_relaunch() {
    let h = Harness::new();
    let document = h.register("book.pdf", "pdf bytes");
    assert_eq!(h.ok("list_bookmarks", json!({})), json!([]));

    let created = h.ok(
        "create_bookmark",
        json!({
            "input": {
                "documentId": document["id"],
                "anchor": {
                    "format": "pdf",
                    "pageIndex": 1,
                    "rects": [{ "x": 0.0, "y": 0.1, "width": 1.0, "height": 0.001 }],
                },
                "label": "Page 2",
            }
        }),
    );
    assert_eq!(created["documentId"], document["id"]);
    assert_eq!(created["label"], "Page 2");
    assert_eq!(created["anchor"]["pageIndex"], 1);

    // Deduplicate same PDF page location while updating its stored anchor/label.
    let updated = h.ok(
        "create_bookmark",
        json!({
            "input": {
                "documentId": document["id"],
                "anchor": {
                    "format": "pdf",
                    "pageIndex": 1,
                    "rects": [{ "x": 0.0, "y": 0.4, "width": 1.0, "height": 0.001 }],
                },
                "label": "Page 2 (updated)",
            }
        }),
    );
    assert_eq!(updated["id"], created["id"]);
    assert_eq!(updated["label"], "Page 2 (updated)");
    assert_eq!(
        h.ok("list_bookmarks", json!({})).as_array().unwrap().len(),
        1
    );

    // Rejects mismatched anchor format.
    let mismatch = h
        .call(
            "create_bookmark",
            json!({
                "input": {
                    "documentId": document["id"],
                    "anchor": {
                        "format": "txt",
                        "startByteOffset": 0,
                        "endByteOffset": 4,
                        "lineIndex": 0,
                    },
                    "label": null,
                }
            }),
        )
        .unwrap_err();
    assert_eq!(mismatch["code"], "invalid_anchor");

    // Reopen database on next launch and verify bookmark persists, then delete it.
    let bookmark_id = created["id"].clone();
    let Harness { dir, app, .. } = h;
    drop(app);

    let next = Harness::in_dir(dir);
    let listed = next.ok("list_bookmarks", json!({}));
    assert_eq!(listed.as_array().unwrap().len(), 1);
    assert_eq!(listed[0]["id"], bookmark_id);

    next.ok("delete_bookmark", json!({ "bookmarkId": bookmark_id }));
    assert_eq!(next.ok("list_bookmarks", json!({})), json!([]));

    let missing = next
        .call("delete_bookmark", json!({ "bookmarkId": bookmark_id }))
        .unwrap_err();
    assert_eq!(missing["code"], "not_found");
}

#[test]
fn independent_annotations_round_trip_and_preserve_shared_cards() {
    let h = Harness::new();
    let document = h.register("book.pdf", "pdf bytes");
    let notebook = h.ok("create_notebook", json!({ "title": "Study" }));

    // Cross-page PDF anchor on an independent annotation.
    let cross_page_anchor = json!({
        "format": "pdf",
        "pageIndex": 0,
        "rects": [{ "x": 0.1, "y": 0.85, "width": 0.8, "height": 0.08 }],
        "pageSpans": [
            {
                "pageIndex": 0,
                "rects": [{ "x": 0.1, "y": 0.85, "width": 0.8, "height": 0.08 }]
            },
            {
                "pageIndex": 1,
                "rects": [{ "x": 0.1, "y": 0.05, "width": 0.7, "height": 0.06 }]
            }
        ]
    });

    let created = h.ok(
        "create_annotation",
        json!({
            "input": {
                "documentId": document["id"],
                "notebookId": notebook["id"],
                "anchor": cross_page_anchor,
                "excerptText": "cross page text",
                "excerptImagePng": null,
                "note": "inline commentary",
                "color": "#fde047",
                "style": "underline",
            }
        }),
    );
    assert_eq!(created["excerptText"], "cross page text");
    assert_eq!(created["style"], "underline");
    assert_eq!(created["note"], "inline commentary");
    assert_eq!(created["color"], "#fde047");
    assert_eq!(created["anchor"], cross_page_anchor);

    let updated = h.ok(
        "update_annotation",
        json!({
            "annotationId": created["id"],
            "patch": {
                "note": "edited commentary",
                "color": "#93c5fd",
                "style": "highlight",
            }
        }),
    );
    assert_eq!(updated["note"], "edited commentary");
    assert_eq!(updated["style"], "highlight");
    assert_eq!(updated["color"], "#93c5fd");

    let graph = h.ok(
        "load_notebook_graph",
        json!({ "notebookId": notebook["id"] }),
    );
    assert_eq!(graph["annotations"].as_array().unwrap().len(), 1);
    assert_eq!(graph["cards"].as_array().unwrap().len(), 0);
    assert_eq!(graph["nodes"].as_array().unwrap().len(), 0);

    h.ok(
        "delete_annotation",
        json!({ "annotationId": created["id"] }),
    );
    let graph_after = h.ok(
        "load_notebook_graph",
        json!({ "notebookId": notebook["id"] }),
    );
    assert_eq!(graph_after["annotations"].as_array().unwrap().len(), 0);
}

#[test]
fn annotation_style_defaults_to_highlight_and_rejects_unknown_styles() {
    let h = Harness::new();
    let document = h.register("notes.txt", "some text");
    let notebook = h.ok("create_notebook", json!({ "title": "Study" }));
    let input = |style: Option<&str>| {
        let mut input = json!({
            "documentId": document["id"],
            "notebookId": notebook["id"],
            "anchor": {
                "format": "txt",
                "startByteOffset": 0,
                "endByteOffset": 4,
                "lineIndex": 0,
            },
            "excerptText": "some",
            "excerptImagePng": null,
            "note": null,
            "color": "#fde047",
        });
        if let Some(style) = style {
            input["style"] = json!(style);
        }
        json!({ "input": input })
    };

    // A caller that predates styles still creates a highlight.
    let created = h.ok("create_annotation", input(None));
    assert_eq!(created["style"], "highlight");

    let error = h
        .call("create_annotation", input(Some("strikethrough")))
        .unwrap_err();
    assert!(error.to_string().contains("strikethrough"), "{error}");

    // A patch without `style` keeps it.
    let updated = h.ok(
        "update_annotation",
        json!({
            "annotationId": created["id"],
            "patch": { "note": null, "color": "#86efac" }
        }),
    );
    assert_eq!(updated["style"], "highlight");
}

#[test]
fn workspace_session_and_touch_document_opened_persist_across_relaunch() {
    let h = Harness::new();
    let first = h.register("first.pdf", "pdf bytes 1");
    let second = h.register("second.txt", "txt bytes 2");
    assert!(first["lastOpenedAt"].is_string());

    let touched = h.ok(
        "touch_document_opened",
        json!({ "documentId": first["id"] }),
    );
    assert!(touched["lastOpenedAt"].is_string());

    let saved = h.ok(
        "save_workspace_session",
        json!({
            "session": {
                "openDocumentIds": [first["id"], second["id"]],
                "activeDocumentId": second["id"],
                "immersive": true,
            }
        }),
    );
    assert_eq!(
        saved,
        json!({
            "openDocumentIds": [first["id"], second["id"]],
            "activeDocumentId": second["id"],
            "immersive": true,
            "paneLayout": {
                "mindMapOpen": false,
                "inspectorOpen": false,
                "mindMapSize": null,
                "inspectorSize": null,
            },
        })
    );

    let first_id = first["id"].clone();
    let second_id = second["id"].clone();
    let Harness { dir, app, .. } = h;
    drop(app);

    let next = Harness::in_dir(dir);
    assert_eq!(
        next.ok("get_workspace_session", json!({})),
        json!({
            "openDocumentIds": [first_id, second_id.clone()],
            "activeDocumentId": second_id,
            "immersive": true,
            "paneLayout": {
                "mindMapOpen": false,
                "inspectorOpen": false,
                "mindMapSize": null,
                "inspectorSize": null,
            },
        })
    );

    // A session saved without the flag, as an older frontend sends it, is not immersive.
    let legacy = next.ok(
        "save_workspace_session",
        json!({ "session": { "openDocumentIds": [first_id], "activeDocumentId": null } }),
    );
    assert_eq!(legacy["immersive"], false);
}

#[test]
fn hide_document_from_recent_persists_across_relaunch_and_reopening_clears_it() {
    let h = Harness::new();
    let doc = h.register("recent.txt", "recent content");
    assert_eq!(doc["hiddenFromRecentAt"], Value::Null);

    let hidden = h.ok(
        "hide_document_from_recent",
        json!({ "documentId": doc["id"] }),
    );
    assert!(hidden["hiddenFromRecentAt"].is_string());

    let listed = h.ok("list_documents", json!({}));
    assert_eq!(listed.as_array().unwrap().len(), 1);
    assert_eq!(
        listed[0]["hiddenFromRecentAt"],
        hidden["hiddenFromRecentAt"]
    );

    let doc_id = doc["id"].clone();
    let hidden_at = hidden["hiddenFromRecentAt"].clone();
    let Harness { dir, app, .. } = h;
    drop(app);

    let next = Harness::in_dir(dir);
    let listed_after_relaunch = next.ok("list_documents", json!({}));
    assert_eq!(listed_after_relaunch.as_array().unwrap().len(), 1);
    assert_eq!(listed_after_relaunch[0]["hiddenFromRecentAt"], hidden_at);

    let touched = next.ok("touch_document_opened", json!({ "documentId": doc_id }));
    assert_eq!(touched["hiddenFromRecentAt"], Value::Null);
}

#[test]
fn restore_document_to_recent_and_delete_managed_copy_over_ipc_225() {
    let h = Harness::new();

    // External document reports isManagedCopy: false and refuses managed copy deletion.
    let ext = h.register("external-book.txt", "external user file");
    assert_eq!(ext["isManagedCopy"], false);
    let err = h
        .call(
            "delete_managed_document_copy",
            json!({ "documentId": ext["id"] }),
        )
        .unwrap_err();
    assert_eq!(err["code"], "invalid_graph");

    // Seed a managed-library book directly via core import_document.
    let (managed_id, managed_path) = {
        let state = h.app.state::<AppState>();
        let mut db = state.database().unwrap();
        let lib = db.managed_library().unwrap().clone();
        let payload = b"managed book bytes";
        let tmp = h.dir.path().join("seed-src.txt");
        std::fs::write(&tmp, payload).unwrap();
        let hash = synapse_core::fs_reader::hash_file(&tmp).unwrap();
        let dest = lib
            .target_path(synapse_core::domain::DocumentFormat::Txt, &hash, "txt")
            .unwrap();
        std::fs::create_dir_all(dest.parent().unwrap()).unwrap();
        std::fs::write(&dest, payload).unwrap();
        let res = db
            .import_document(
                &dest,
                &hash,
                "Synced Novel",
                synapse_core::domain::DocumentFormat::Txt,
            )
            .unwrap();
        (res.document().id.clone(), dest)
    };

    let listed = h.ok("list_documents", json!({}));
    let managed = listed
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d["id"] == managed_id)
        .unwrap();
    assert_eq!(managed["isManagedCopy"], true);

    // Hide and restore via restore_document_to_recent (without changing lastOpenedAt).
    let hidden = h.ok(
        "hide_document_from_recent",
        json!({ "documentId": managed_id }),
    );
    assert!(hidden["hiddenFromRecentAt"].is_string());
    let restored = h.ok(
        "restore_document_to_recent",
        json!({ "documentId": managed_id }),
    );
    assert_eq!(restored["hiddenFromRecentAt"], Value::Null);
    assert_eq!(restored["lastOpenedAt"], Value::Null);
    assert_eq!(restored["isManagedCopy"], true);

    // Deleting an unannotated managed copy removes both the DB row and managed file.
    let deleted = h.ok(
        "delete_managed_document_copy",
        json!({ "documentId": managed_id }),
    );
    assert_eq!(deleted["documentId"], managed_id);
    assert_eq!(deleted["documentDeleted"], true);
    assert_eq!(deleted["fileDeleted"], true);
    assert_eq!(deleted["preservedAnnotations"], 0);
    assert_eq!(deleted["document"], Value::Null);
    assert!(!managed_path.exists());
}

#[test]
fn set_document_display_title_sanitizes_persists_and_clears_over_ipc() {
    let h = Harness::new();
    let doc = h.register("pg1342.txt", "pride and prejudice");
    assert_eq!(doc["displayTitle"], Value::Null);

    let updated = h.ok(
        "set_document_display_title",
        json!({
            "documentId": doc["id"],
            "displayTitle": "  Pride and\nPrejudice ",
            "expectedFileHash": doc["fileHash"],
        }),
    );
    assert_eq!(updated["title"], "pg1342");
    assert_eq!(updated["displayTitle"], "Pride and");

    // Wrong expectedFileHash is a no-op returning null and leaves the record unchanged.
    let mismatched = h.ok(
        "set_document_display_title",
        json!({
            "documentId": doc["id"],
            "displayTitle": "Stale Source Title",
            "expectedFileHash": "wrong-hash",
        }),
    );
    assert_eq!(mismatched, Value::Null);

    let doc_id = doc["id"].clone();
    let doc_hash = doc["fileHash"].clone();
    let Harness { dir, app, .. } = h;
    drop(app);

    let next = Harness::in_dir(dir);
    let listed = next.ok("list_documents", json!({}));
    assert_eq!(listed[0]["title"], "pg1342");
    assert_eq!(listed[0]["displayTitle"], "Pride and");

    let cleared = next.ok(
        "set_document_display_title",
        json!({
            "documentId": doc_id,
            "displayTitle": null,
            "expectedFileHash": doc_hash,
        }),
    );
    assert_eq!(cleared["displayTitle"], Value::Null);
}

#[test]
fn set_document_bilingual_swapped_persists_across_relaunch_and_rejects_non_epub() {
    let h = Harness::new();
    let epub = h.register("parallel.epub", "epub bytes");
    let pdf = h.register("slides.pdf", "pdf bytes");
    assert_eq!(epub["epubBilingualSwapped"], false);

    let swapped = h.ok(
        "set_document_bilingual_swapped",
        json!({ "documentId": epub["id"], "swapped": true }),
    );
    assert_eq!(swapped["epubBilingualSwapped"], true);

    assert_eq!(
        h.call(
            "set_document_bilingual_swapped",
            json!({ "documentId": pdf["id"], "swapped": true }),
        )
        .unwrap_err()["code"],
        "invalid_preferences"
    );
    assert_eq!(
        h.call(
            "set_document_bilingual_swapped",
            json!({ "documentId": "missing", "swapped": true }),
        )
        .unwrap_err()["code"],
        "not_found"
    );

    let epub_id = epub["id"].clone();
    let Harness { dir, app, .. } = h;
    drop(app);

    let next = Harness::in_dir(dir);
    let listed = next.ok("list_documents", json!({}));
    let persisted = listed
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d["id"] == epub_id)
        .unwrap();
    assert_eq!(persisted["epubBilingualSwapped"], true);

    let unswapped = next.ok(
        "set_document_bilingual_swapped",
        json!({ "documentId": epub_id, "swapped": false }),
    );
    assert_eq!(unswapped["epubBilingualSwapped"], false);
}

#[test]
fn annotation_location_label_round_trips_and_names_capture_cards_over_ipc() {
    let h = Harness::new();
    let txt = h.register("book.txt", "hello world");
    let pdf = h.register("slides.pdf", "pdf bytes");
    let notebook = h.ok("create_notebook", json!({ "title": "Study" }));

    // Excerpt with locationLabel sanitizes, persists, and reloads through load_notebook_graph.
    let created = h.ok(
        "create_excerpt",
        json!({
            "input": {
                "documentId": txt["id"],
                "notebookId": notebook["id"],
                "anchor": { "format": "txt", "startByteOffset": 0, "endByteOffset": 5, "lineIndex": 0 },
                "excerptText": "hello",
                "excerptImagePng": null,
                "color": "#fde047",
                "parentNodeId": null,
                "posX": 10.0,
                "posY": 20.0,
                "locationLabel": "  Chapter 1 · Line 1 \nignored ",
            }
        }),
    );
    assert_eq!(created["annotation"]["locationLabel"], "Chapter 1 · Line 1");
    assert_eq!(created["card"]["title"], "hello");

    // Capture excerpt with locationLabel gets a descriptive default title ("Figure · ...").
    let capture = h
        .capture(&pdf, &notebook, json!({ "locationLabel": "Ch. 3 · p. 12" }))
        .unwrap();
    assert_eq!(capture["annotation"]["locationLabel"], "Ch. 3 · p. 12");
    assert_eq!(capture["card"]["title"], "Figure · Ch. 3 · p. 12");

    // Independent annotation also persists locationLabel, and omitting it stays valid.
    let annotated = h.ok(
        "create_annotation",
        json!({
            "input": {
                "documentId": txt["id"],
                "notebookId": notebook["id"],
                "anchor": { "format": "txt", "startByteOffset": 6, "endByteOffset": 11, "lineIndex": 0 },
                "excerptText": "world",
                "excerptImagePng": null,
                "note": "key term",
                "color": "#fde047",
                "style": "highlight",
                "locationLabel": "Line 1",
            }
        }),
    );
    assert_eq!(annotated["locationLabel"], "Line 1");

    let omitted = h.ok(
        "create_annotation",
        json!({
            "input": {
                "documentId": txt["id"],
                "notebookId": notebook["id"],
                "anchor": { "format": "txt", "startByteOffset": 0, "endByteOffset": 5, "lineIndex": 0 },
                "excerptText": "hello",
                "excerptImagePng": null,
                "note": null,
                "color": "#fde047",
                "style": "highlight",
            }
        }),
    );
    assert_eq!(omitted["locationLabel"], Value::Null);

    let graph = h.ok(
        "load_notebook_graph",
        json!({ "notebookId": notebook["id"] }),
    );
    let annotations = graph["annotations"].as_array().unwrap();
    assert_eq!(annotations.len(), 4);
    assert!(
        annotations
            .iter()
            .any(|a| a["id"] == created["annotation"]["id"]
                && a["locationLabel"] == "Chapter 1 · Line 1")
    );
    assert!(
        annotations.iter().any(
            |a| a["id"] == capture["annotation"]["id"] && a["locationLabel"] == "Ch. 3 · p. 12"
        )
    );
    assert!(
        annotations
            .iter()
            .any(|a| a["id"] == annotated["id"] && a["locationLabel"] == "Line 1")
    );
    assert!(
        annotations
            .iter()
            .any(|a| a["id"] == omitted["id"] && a["locationLabel"] == Value::Null)
    );

    // Content-changing relink over IPC clears locationLabel for active and soft-deleted annotations.
    h.ok(
        "delete_annotation",
        json!({ "annotationId": annotated["id"] }),
    );
    std::fs::write(h.dir.path().join("book.txt"), "completely revised text").unwrap();
    let relinked = h.ok(
        "relink_document",
        json!({ "documentId": txt["id"], "confirmInPlace": true }),
    );
    assert_eq!(relinked["contentChanged"], true);

    let after_relink = h.ok(
        "load_notebook_graph",
        json!({ "notebookId": notebook["id"] }),
    );
    let after_annotations = after_relink["annotations"].as_array().unwrap();
    assert!(
        after_annotations
            .iter()
            .any(|a| a["id"] == created["annotation"]["id"] && a["locationLabel"] == Value::Null)
    );
    assert!(
        after_annotations.iter().any(
            |a| a["id"] == capture["annotation"]["id"] && a["locationLabel"] == "Ch. 3 · p. 12"
        )
    );
    let restored = h.ok(
        "restore_annotation",
        json!({ "annotationId": annotated["id"] }),
    );
    assert_eq!(restored["annotation"]["locationLabel"], Value::Null);

    // Stale expectedFileHash from before relink is rejected on create_excerpt and create_annotation.
    let stale_excerpt_err = h
        .call(
            "create_excerpt",
            json!({
                "input": {
                    "documentId": txt["id"],
                    "notebookId": notebook["id"],
                    "anchor": { "format": "txt", "startByteOffset": 0, "endByteOffset": 5, "lineIndex": 0 },
                    "excerptText": "hello",
                    "excerptImagePng": null,
                    "color": "#fde047",
                    "parentNodeId": null,
                    "posX": 0.0,
                    "posY": 0.0,
                    "locationLabel": "Old chapter · Line 1",
                    "expectedFileHash": txt["fileHash"],
                }
            }),
        )
        .unwrap_err();
    assert_eq!(stale_excerpt_err["code"], "invalid_anchor");

    let stale_ann_err = h
        .call(
            "create_annotation",
            json!({
                "input": {
                    "documentId": txt["id"],
                    "notebookId": notebook["id"],
                    "anchor": { "format": "txt", "startByteOffset": 0, "endByteOffset": 5, "lineIndex": 0 },
                    "excerptText": "hello",
                    "excerptImagePng": null,
                    "note": null,
                    "color": "#fde047",
                    "style": "highlight",
                    "locationLabel": "Old chapter · Line 1",
                    "expectedFileHash": txt["fileHash"],
                }
            }),
        )
        .unwrap_err();
    assert_eq!(stale_ann_err["code"], "invalid_anchor");
}

#[test]
fn menu_item_states_accept_exactly_what_the_frontend_sends() {
    let h = Harness::new();
    // The mock runtime cannot build a native menu, so this checks the wire format and
    // that a window without a menu (tests, or a platform without one) is not an error.
    // `menu::tests` checks the menu contract itself.
    h.ok(
        "set_menu_item_states",
        json!({
            "states": [
                { "id": "bookmarks.toggle", "enabled": true, "title": "Remove Bookmark" },
                { "id": "view.rotateLeft", "enabled": false },
                { "id": "not.a.command", "enabled": true },
            ]
        }),
    );
    assert!(
        h.call(
            "set_menu_item_states",
            json!({ "states": [{ "id": "file.open", "enabled": true, "checked": true }] }),
        )
        .is_err()
    );
    assert!(
        h.call(
            "set_menu_item_states",
            json!({ "states": [{ "id": "file.open" }] })
        )
        .is_err()
    );
}

#[test]
fn verify_and_relink_document_source_grants_asset_scope_and_preserves_annotations() {
    let h = Harness::new();
    let doc = h.register("source.txt", "original text");
    let doc_id = doc["id"].as_str().unwrap();

    let status = h.ok("verify_document_source", json!({ "documentId": doc_id }));
    assert_eq!(status["state"], "ok");
    assert_eq!(status["currentFileHash"], doc["fileHash"]);

    // Modify file in-place: `verify_document_source` reports `changed`, and `relink_document`
    // with `confirmInPlace: true` updates the hash without needing a native picker.
    let source_path = h.dir.path().join("source.txt");
    std::fs::write(&source_path, "updated text content").unwrap();
    let changed = h.ok("verify_document_source", json!({ "documentId": doc_id }));
    assert_eq!(changed["state"], "changed");

    let confirmed = h.ok(
        "relink_document",
        json!({ "documentId": doc_id, "confirmInPlace": true }),
    );
    assert_eq!(confirmed["contentChanged"], true);
    assert_eq!(confirmed["previousFileHash"], doc["fileHash"]);
    assert_eq!(
        confirmed["document"]["fileHash"],
        changed["currentFileHash"]
    );

    // Move file to a new path and relink via `relink_and_grant`: asset scope is granted to new path.
    let moved_path = h.dir.path().join("relocated.txt");
    std::fs::rename(&source_path, &moved_path).unwrap();
    let missing = h.ok("verify_document_source", json!({ "documentId": doc_id }));
    assert_eq!(missing["state"], "missing");

    let relinked =
        serde_json::to_value(relink_and_grant(h.app.handle(), doc_id, &moved_path).unwrap())
            .unwrap();
    assert_eq!(relinked["contentChanged"], false);
    assert_eq!(relinked["document"]["title"], "relocated");
    assert!(h.asset_allowed(&moved_path));
}

#[test]
fn reanchor_annotation_validates_hash_and_updates_anchor_over_ipc() {
    let h = Harness::new();
    let doc = h.register("notes.txt", "first\nsecond\n");
    let doc_id = doc["id"].as_str().unwrap();
    let old_hash = doc["fileHash"].as_str().unwrap();
    let notebook = h.ok("create_notebook", json!({ "title": "Study" }));

    let created = h.ok(
        "create_annotation",
        json!({
            "input": {
                "documentId": doc_id,
                "notebookId": notebook["id"],
                "anchor": { "format": "txt", "startByteOffset": 6, "endByteOffset": 12, "lineIndex": 1 },
                "excerptText": "second",
                "excerptImagePng": null,
                "note": null,
                "color": "#fde047",
                "style": "highlight",
                "locationLabel": "Line 2",
                "expectedFileHash": old_hash,
            }
        }),
    );
    assert_eq!(created["sourceFileHash"], old_hash);

    let source_path = h.dir.path().join("notes.txt");
    std::fs::write(&source_path, "preface\nfirst\nsecond\n").unwrap();
    let relinked = h.ok(
        "relink_document",
        json!({ "documentId": doc_id, "confirmInPlace": true }),
    );
    let new_hash = relinked["document"]["fileHash"].as_str().unwrap();
    assert_ne!(new_hash, old_hash);

    let rejected = h
        .call(
            "reanchor_annotation",
            json!({
                "input": {
                    "annotationId": created["id"],
                    "anchor": { "format": "txt", "startByteOffset": 14, "endByteOffset": 20, "lineIndex": 2 },
                    "locationLabel": "Line 3",
                    "expectedFileHash": old_hash,
                }
            }),
        )
        .unwrap_err();
    assert_eq!(rejected["code"], "invalid_anchor");

    let updated = h.ok(
        "reanchor_annotation",
        json!({
            "input": {
                "annotationId": created["id"],
                "anchor": { "format": "txt", "startByteOffset": 14, "endByteOffset": 20, "lineIndex": 2 },
                "locationLabel": "Line 3",
                "expectedFileHash": new_hash,
            }
        }),
    );
    assert_eq!(updated["anchor"]["startByteOffset"], 14);
    assert_eq!(updated["anchor"]["lineIndex"], 2);
    assert_eq!(updated["locationLabel"], "Line 3");
    assert_eq!(updated["sourceFileHash"], new_hash);
}

#[test]
fn delete_card_and_restore_card_round_trip_over_ipc() {
    let h = Harness::new();
    let doc = h.register("notes.txt", "parent child");
    let notebook = h.ok("create_notebook", json!({ "title": "Study" }));

    let parent = h.excerpt(&doc, &notebook, None);
    let child = h.excerpt(&doc, &notebook, Some(&parent["node"]));

    h.ok(
        "update_card",
        json!({
            "cardId": parent["card"]["id"],
            "patch": { "title": "Parent", "markdownNotes": "Saved note", "tags": ["t1", "t2"] },
        }),
    );

    let deleted = h.ok("delete_card", json!({ "cardId": parent["card"]["id"] }));
    assert_eq!(deleted["cardId"], parent["card"]["id"]);
    assert_eq!(deleted["nodeIds"], json!([parent["node"]["id"]]));
    assert_eq!(
        deleted["rerootedChildNodeIds"],
        json!([child["node"]["id"]])
    );
    assert_eq!(deleted["edgeIds"].as_array().unwrap().len(), 1);

    let graph = h.ok(
        "load_notebook_graph",
        json!({ "notebookId": notebook["id"] }),
    );
    // Highlight stays in reader; child is re-rooted, not deleted.
    assert_eq!(graph["annotations"].as_array().unwrap().len(), 2);
    assert_eq!(graph["cards"].as_array().unwrap().len(), 1);
    assert_eq!(graph["nodes"][0]["id"], child["node"]["id"]);
    assert_eq!(graph["nodes"][0]["parentNodeId"], Value::Null);
    assert!(graph["edges"].as_array().unwrap().is_empty());

    let missing = h
        .call("delete_card", json!({ "cardId": parent["card"]["id"] }))
        .unwrap_err();
    assert_eq!(missing["code"], "not_found");

    let restored = h.ok("restore_card", json!({ "cardId": parent["card"]["id"] }));
    assert_eq!(restored["card"]["title"], "Parent");
    assert_eq!(restored["card"]["markdownNotes"], "Saved note");
    assert_eq!(restored["card"]["tags"], json!(["t1", "t2"]));
    assert_eq!(restored["nodes"][0]["id"], parent["node"]["id"]);
    assert_eq!(restored["edges"].as_array().unwrap().len(), 1);
    assert_eq!(
        restored["reparentedChildren"][0]["parentNodeId"],
        parent["node"]["id"]
    );

    // "Source removed" cards can also be deleted cleanly.
    h.ok(
        "delete_annotation",
        json!({ "annotationId": child["annotation"]["id"] }),
    );
    let deleted_orphan = h.ok("delete_card", json!({ "cardId": child["card"]["id"] }));
    assert_eq!(deleted_orphan["cardId"], child["card"]["id"]);
}

#[test]
fn workspace_session_round_trips_pane_layout_and_defaults_without_it() {
    let h = Harness::new();
    let initial = h.ok("get_workspace_session", json!({}));
    assert_eq!(
        initial["paneLayout"],
        json!({
            "mindMapOpen": false,
            "inspectorOpen": false,
            "mindMapSize": null,
            "inspectorSize": null,
        })
    );

    let saved = h.ok(
        "save_workspace_session",
        json!({
            "session": {
                "openDocumentIds": [],
                "activeDocumentId": null,
                "immersive": false,
                "paneLayout": {
                    "mindMapOpen": true,
                    "inspectorOpen": true,
                    "mindMapSize": 40.0,
                    "inspectorSize": 25.0,
                }
            }
        }),
    );
    assert_eq!(saved["paneLayout"]["mindMapOpen"], true);
    assert_eq!(saved["paneLayout"]["inspectorOpen"], true);
    assert_eq!(saved["paneLayout"]["mindMapSize"], 40.0);
    assert_eq!(saved["paneLayout"]["inspectorSize"], 25.0);

    // Older payload omitting `paneLayout` still deserializes via `#[serde(default)]`.
    let legacy = h.ok(
        "save_workspace_session",
        json!({
            "session": {
                "openDocumentIds": [],
                "activeDocumentId": null,
                "immersive": true,
            }
        }),
    );
    assert_eq!(legacy["immersive"], true);
    assert_eq!(legacy["paneLayout"]["mindMapOpen"], false);
}

#[test]
fn confirm_flush_before_close_acknowledges_pending_token() {
    let h = Harness::new();
    let coordinator = h.app.state::<CloseFlushCoordinator>();
    let token = match coordinator.begin_close() {
        CloseDecision::StartFlush(token) => token,
        other => panic!("expected StartFlush, got {other:?}"),
    };
    h.ok("confirm_flush_before_close", json!({ "token": token }));
    assert!(coordinator.wait_for_flush(token, std::time::Duration::from_millis(50)));
}

/// T-27: Hashing a large/slow file during `register_and_grant`, `relink_and_grant`,
/// or `verify_document_source` must never hold `Mutex<Database>`, so concurrent
/// database commands (such as debounced cursor saves) complete immediately.
#[test]
fn database_commands_complete_while_file_hashing_is_in_progress() {
    use std::sync::mpsc;
    use std::time::Duration;
    use synapse_core::db::{
        hash_document_for_registration, hash_document_for_relink_with_fingerprint,
    };
    use synapse_core::domain::DocumentSourceState;
    use synapse_core::fs_reader::hash_file;

    let h = Harness::new();
    let existing = h.register("existing.txt", "initial content");
    let existing_id = existing["id"].as_str().unwrap().to_owned();
    let timeout = Duration::from_secs(5);

    // 1. `register_and_grant` releases DB lock (never holds it) during hashing.
    let slow_register_path = h.dir.path().join("slow-register.txt");
    std::fs::write(&slow_register_path, "large book bytes").unwrap();
    {
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let app = h.app.handle().clone();
        let path = slow_register_path.clone();

        let worker = std::thread::spawn(move || {
            register_and_grant_with_hasher(&app, &path, |p| {
                entered_tx.send(()).unwrap();
                release_rx
                    .recv_timeout(timeout)
                    .expect("main thread should complete DB command and release hasher");
                hash_document_for_registration(p)
            })
        });

        entered_rx
            .recv_timeout(timeout)
            .expect("register hasher should start");
        // If the DB lock were held during hashing, this IPC write would deadlock.
        h.ok(
            "update_document_cursor",
            json!({
                "documentId": existing_id,
                "anchor": { "format": "txt", "startByteOffset": 0, "endByteOffset": 7, "lineIndex": 0 },
                "progress": 0.25,
            }),
        );
        release_tx.send(()).unwrap();

        let registered = worker
            .join()
            .expect("register worker should not panic")
            .expect("register_and_grant should succeed");
        assert_eq!(registered.title, "slow-register");
        assert!(h.asset_allowed(&slow_register_path));
    }

    // 2. `verify_document_source` drops DB lock before `fs::metadata` and `hash_file`.
    {
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let app = h.app.handle().clone();
        let doc_id = existing_id.clone();

        let worker = std::thread::spawn(move || {
            verify_document_source_with_hasher(&app, &doc_id, |p| {
                entered_tx.send(()).unwrap();
                release_rx
                    .recv_timeout(timeout)
                    .expect("main thread should complete DB command and release hasher");
                hash_file(p)
            })
        });

        entered_rx
            .recv_timeout(timeout)
            .expect("verify hasher should start");
        h.ok(
            "update_document_cursor",
            json!({
                "documentId": existing_id,
                "anchor": { "format": "txt", "startByteOffset": 0, "endByteOffset": 7, "lineIndex": 0 },
                "progress": 0.5,
            }),
        );
        release_tx.send(()).unwrap();

        let status = worker
            .join()
            .expect("verify worker should not panic")
            .expect("verify_document_source should succeed");
        assert_eq!(status.state, DocumentSourceState::Ok);
    }

    // 3. `relink_and_grant` drops DB lock before hashing, then rechecks invariants on commit.
    let slow_relink_path = h.dir.path().join("slow-relink.txt");
    std::fs::write(&slow_relink_path, "revised book bytes").unwrap();
    {
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let app = h.app.handle().clone();
        let doc_id = existing_id.clone();
        let path = slow_relink_path.clone();

        let worker = std::thread::spawn(move || {
            relink_and_grant_with_hasher(&app, &doc_id, &path, |format, p| {
                entered_tx.send(()).unwrap();
                release_rx
                    .recv_timeout(timeout)
                    .expect("main thread should complete DB command and release hasher");
                hash_document_for_relink_with_fingerprint(format, p)
            })
        });

        entered_rx
            .recv_timeout(timeout)
            .expect("relink hasher should start");
        h.ok(
            "update_document_cursor",
            json!({
                "documentId": existing_id,
                "anchor": { "format": "txt", "startByteOffset": 0, "endByteOffset": 7, "lineIndex": 0 },
                "progress": 0.75,
            }),
        );
        release_tx.send(()).unwrap();

        let relinked = worker
            .join()
            .expect("relink worker should not panic")
            .expect("relink_and_grant should succeed");
        assert!(relinked.content_changed);
        assert_eq!(relinked.document.title, "slow-relink");
        assert!(h.asset_allowed(&slow_relink_path));
    }

    // 4. Concurrent registration of the same file while `relink_and_grant` is hashing
    // is caught by the commit transaction's `file_hash` uniqueness recheck.
    let colliding_path = h.dir.path().join("colliding.txt");
    std::fs::write(&colliding_path, "colliding content").unwrap();
    {
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let app = h.app.handle().clone();
        let doc_id = existing_id.clone();
        let path = colliding_path.clone();

        let worker = std::thread::spawn(move || {
            relink_and_grant_with_hasher(&app, &doc_id, &path, |format, p| {
                entered_tx.send(()).unwrap();
                release_rx
                    .recv_timeout(timeout)
                    .expect("main thread should register colliding doc and release hasher");
                hash_document_for_relink_with_fingerprint(format, p)
            })
        });

        entered_rx
            .recv_timeout(timeout)
            .expect("relink collision hasher should start");
        let colliding_doc = register_and_grant(h.app.handle(), &colliding_path).unwrap();
        h.ok(
            "create_bookmark",
            json!({
                "input": {
                    "documentId": colliding_doc.id,
                    "anchor": { "format": "txt", "startByteOffset": 0, "endByteOffset": 5, "lineIndex": 0 },
                    "label": "Keep colliding doc",
                }
            }),
        );
        release_tx.send(()).unwrap();

        let err = worker
            .join()
            .expect("relink collision worker should not panic")
            .expect_err("commit should reject hash collision introduced during hashing");
        assert_eq!(serde_json::to_value(err).unwrap()["code"], "invalid_graph");
    }
}

/// Issue #214: when confirming or relinking a freshly modified file (within the
/// coarse filesystem timestamp window), the second content verification read
/// must run strictly OUTSIDE the global `AppState` database lock so unrelated
/// database commands (cursor updates, bookmarks, reads) never block on file I/O.
#[test]
fn database_commands_complete_during_second_off_lock_reverify_read() {
    use std::sync::mpsc;
    use std::time::Duration;
    use synapse_core::db::hash_document_for_relink_with_fingerprint;
    use synapse_core::fs_reader::hash_file_with_fingerprint;

    let h = Harness::new();
    let timeout = Duration::from_secs(5);
    let doc = h.register("paper.txt", "initial version");
    let doc_id = doc["id"].as_str().unwrap().to_owned();
    let doc_path = h.dir.path().join("paper.txt");

    // 1) In-place confirmation (`confirm_relink_in_place_and_grant_with_hashers`):
    //    overwrite `paper.txt` right now (inside the 2s racy window), let the 1st
    //    hash return immediately, and pause ONLY the 2nd off-lock verification read.
    std::fs::write(&doc_path, "updated in place").unwrap();
    {
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let app = h.app.handle().clone();
        let id = doc_id.clone();

        let worker = std::thread::spawn(move || {
            crate::access::confirm_relink_in_place_and_grant_with_hashers(
                &app,
                &id,
                None,
                hash_file_with_fingerprint,
                |p| {
                    entered_tx.send(()).unwrap();
                    release_rx
                        .recv_timeout(timeout)
                        .expect("main thread should finish DB commands and release 2nd read");
                    hash_file_with_fingerprint(p)
                },
            )
        });

        entered_rx
            .recv_timeout(timeout)
            .expect("freshly modified file must trigger the off-lock 2nd read");

        // Unrelated DB commands MUST complete while the 2nd content read is paused.
        h.ok(
            "update_document_cursor",
            json!({
                "documentId": doc_id,
                "anchor": { "format": "txt", "startByteOffset": 0, "endByteOffset": 4, "lineIndex": 0 },
                "progress": 0.4,
            }),
        );
        let bm = h.ok(
            "create_bookmark",
            json!({
                "input": {
                    "documentId": doc_id,
                    "anchor": { "format": "txt", "startByteOffset": 0, "endByteOffset": 4, "lineIndex": 0 },
                    "label": "Created during 2nd read",
                }
            }),
        );
        assert_eq!(bm["label"], "Created during 2nd read");

        release_tx.send(()).unwrap();
        let confirmed = worker
            .join()
            .expect("confirm worker should not panic")
            .expect("in-place confirmation should succeed after off-lock 2nd read");
        assert!(confirmed.content_changed);
    }

    // 2) Picker relink (`relink_and_grant_with_hashers`): freshly written replacement
    //    file pauses ONLY on the 2nd off-lock verification read while DB commands run.
    let picked_path = h.dir.path().join("picked-fresh.txt");
    std::fs::write(&picked_path, "fresh picker target").unwrap();
    {
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let app = h.app.handle().clone();
        let id = doc_id.clone();
        let path = picked_path.clone();

        let worker = std::thread::spawn(move || {
            crate::access::relink_and_grant_with_hashers(
                &app,
                &id,
                &path,
                None,
                hash_document_for_relink_with_fingerprint,
                |format, p| {
                    entered_tx.send(()).unwrap();
                    release_rx.recv_timeout(timeout).expect(
                        "main thread should finish DB commands and release picker 2nd read",
                    );
                    hash_document_for_relink_with_fingerprint(format, p)
                },
            )
        });

        entered_rx
            .recv_timeout(timeout)
            .expect("freshly written picker target must trigger the off-lock 2nd read");

        // Unrelated DB commands MUST complete without waiting on the 2nd content read.
        let docs = h.ok("list_documents", json!({}));
        assert_eq!(docs.as_array().unwrap().len(), 1);
        h.ok(
            "update_document_cursor",
            json!({
                "documentId": doc_id,
                "anchor": { "format": "txt", "startByteOffset": 0, "endByteOffset": 4, "lineIndex": 0 },
                "progress": 0.6,
            }),
        );

        release_tx.send(()).unwrap();
        let relinked = worker
            .join()
            .expect("picker relink worker should not panic")
            .expect("picker relink should succeed after off-lock 2nd read");
        assert!(relinked.content_changed);
        assert_eq!(relinked.document.title, "picked-fresh");
        assert!(h.asset_allowed(&picked_path));
    }

    // 3) Same-length in-place overwrite injected while the 2nd off-lock read is paused
    //    must discard the confirmation with zero writes (preserving original hash,
    //    duplicate record, and both saved PDF layouts).
    let pdf_path = h.dir.path().join("race-pdf.pdf");
    let bytes_a = b"%PDF-1.4\npdf-ver-a";
    let bytes_b = b"%PDF-1.4\npdf-ver-b";
    let bytes_c = b"%PDF-1.4\npdf-ver-c";
    assert_eq!(bytes_b.len(), bytes_c.len());
    std::fs::write(&pdf_path, bytes_a).unwrap();
    let pdf_orig = register_and_grant(h.app.handle(), &pdf_path).unwrap();
    h.ok(
        "create_bookmark",
        json!({
            "input": {
                "documentId": pdf_orig.id,
                "anchor": {
                    "format": "pdf",
                    "pageIndex": 0,
                    "rects": [{ "x": 0.1, "y": 0.1, "width": 0.2, "height": 0.05 }]
                },
                "label": "Orig PDF",
            }
        }),
    );
    h.ok(
        "save_pdf_layout",
        json!({
            "documentId": pdf_orig.id,
            "layout": {
                "displayMode": "continuous",
                "zoomMode": "fit-width",
                "scale": 1.0,
                "rotation": 0,
                "coverPageAlone": false
            }
        }),
    );
    let staged_b = h.dir.path().join("staged-race-b.pdf");
    std::fs::write(&staged_b, bytes_b).unwrap();
    let pdf_dup_b = register_and_grant(h.app.handle(), &staged_b).unwrap();
    std::fs::rename(&staged_b, &pdf_path).unwrap();
    let moved_dup_b = register_and_grant(h.app.handle(), &pdf_path).unwrap();
    assert_eq!(moved_dup_b.id, pdf_dup_b.id);
    h.ok(
        "save_pdf_layout",
        json!({
            "documentId": pdf_dup_b.id,
            "layout": {
                "displayMode": "two-page",
                "zoomMode": "fit-width",
                "scale": 1.0,
                "rotation": 90,
                "coverPageAlone": false
            }
        }),
    );

    let paused = h.ok(
        "relink_document",
        json!({ "documentId": pdf_orig.id, "confirmInPlace": true }),
    );
    let conflict = &paused["layoutConflict"];
    let resolution: synapse_core::domain::DuplicatePdfLayoutResolution =
        serde_json::from_value(json!({
            "choice": "keep-duplicate",
            "originalFileHash": conflict["originalFileHash"],
            "targetFileHash": conflict["targetFileHash"],
            "duplicateDocumentId": conflict["duplicateDocumentId"],
            "originalLayout": conflict["originalLayout"],
            "duplicateLayout": conflict["duplicateLayout"],
        }))
        .unwrap();

    {
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let app = h.app.handle().clone();
        let orig_id = pdf_orig.id.clone();
        let res = resolution.clone();

        let worker = std::thread::spawn(move || {
            crate::access::confirm_relink_in_place_and_grant_with_hashers(
                &app,
                &orig_id,
                Some(&res),
                hash_file_with_fingerprint,
                |p| {
                    entered_tx.send(()).unwrap();
                    release_rx
                        .recv_timeout(timeout)
                        .expect("main thread should overwrite file and release 2nd read");
                    hash_file_with_fingerprint(p)
                },
            )
        });

        entered_rx
            .recv_timeout(timeout)
            .expect("2nd off-lock read should start");
        // Inject same-length in-place overwrite while 2nd read is paused (off-lock!).
        std::fs::write(&pdf_path, bytes_c).unwrap();
        release_tx.send(()).unwrap();

        let err = worker
            .join()
            .expect("race worker should not panic")
            .expect_err("same-length overwrite during 2nd read must discard confirmation");
        assert_eq!(serde_json::to_value(err).unwrap()["code"], "invalid_graph");
    }

    // Zero writes: original hash, both PDF records, and both saved layouts remain untouched.
    let docs_after = h.ok("list_documents", json!({}));
    let orig_after = docs_after
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d["id"] == pdf_orig.id)
        .unwrap();
    assert_eq!(orig_after["fileHash"], pdf_orig.file_hash);
    assert!(
        docs_after
            .as_array()
            .unwrap()
            .iter()
            .any(|d| d["id"] == pdf_dup_b.id)
    );
    assert_eq!(
        h.ok("get_pdf_layout", json!({ "documentId": pdf_orig.id }))["displayMode"],
        "continuous"
    );
    assert_eq!(
        h.ok("get_pdf_layout", json!({ "documentId": pdf_dup_b.id }))["rotation"],
        90
    );
    assert_eq!(
        h.ok(
            "verify_document_source",
            json!({ "documentId": pdf_orig.id })
        )["state"],
        "changed"
    );
}

/// If a document is relinked while `verify_document_source` is hashing the old
/// file outside `Mutex<Database>`, verification must detect the changed record
/// and retry against the relinked file instead of returning a stale `Changed`.
#[test]
fn verify_document_source_rechecks_after_concurrent_relink() {
    use std::sync::mpsc;
    use std::time::Duration;
    use synapse_core::domain::DocumentSourceState;
    use synapse_core::fs_reader::hash_file;

    let h = Harness::new();
    let doc = h.register("original.txt", "original content");
    let doc_id = doc["id"].as_str().unwrap().to_owned();
    let original_path = h.dir.path().join("original.txt");
    std::fs::write(&original_path, "modified original content").unwrap();

    let relinked_path = h.dir.path().join("relinked.txt");
    std::fs::write(&relinked_path, "relinked valid content").unwrap();

    let (entered_tx, entered_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let timeout = Duration::from_secs(5);
    let app = h.app.handle().clone();
    let worker_doc_id = doc_id.clone();

    let worker = std::thread::spawn(move || {
        let mut attempts = 0usize;
        let status = verify_document_source_with_hasher(&app, &worker_doc_id, |p| {
            attempts += 1;
            if attempts == 1 {
                entered_tx.send(p.to_path_buf()).unwrap();
                release_rx
                    .recv_timeout(timeout)
                    .expect("main thread should relink document and release hasher");
            }
            hash_file(p)
        })?;
        Ok::<_, crate::error::IpcError>((status, attempts))
    });

    let first_hashed_path = entered_rx
        .recv_timeout(timeout)
        .expect("verify hasher should start on original file");
    assert_eq!(first_hashed_path, original_path);

    let relinked = relink_and_grant(h.app.handle(), &doc_id, &relinked_path)
        .expect("relink_and_grant should succeed while verify is paused");
    release_tx.send(()).unwrap();

    let (status, attempts) = worker
        .join()
        .expect("verify worker should not panic")
        .expect("verify_document_source should succeed after retry");
    assert_eq!(attempts, 2);
    assert_eq!(status.state, DocumentSourceState::Ok);
    assert_eq!(status.current_file_hash, Some(relinked.document.file_hash));
}

// ---------------------------------------------------------------------------
// LAN Book Sync IPC, Confirmation, Lifecycle & Info.plist Tests (#143)
// ---------------------------------------------------------------------------

struct StaticInterfaceProvider(Vec<synapse_lan::RawInterface>);

impl synapse_lan::InterfaceProvider for StaticInterfaceProvider {
    fn list_interfaces(&self) -> synapse_lan::LanResult<Vec<synapse_lan::RawInterface>> {
        Ok(self.0.clone())
    }
}

fn fake_lan_interface_provider() -> std::sync::Arc<dyn synapse_lan::InterfaceProvider> {
    std::sync::Arc::new(StaticInterfaceProvider(vec![synapse_lan::RawInterface {
        name: "en0".into(),
        ip: std::net::Ipv4Addr::new(192, 168, 42, 10),
        netmask: std::net::Ipv4Addr::new(255, 255, 255, 0),
        prefix_len: 24,
        is_up: true,
        is_loopback: false,
        is_broadcast: true,
        is_point_to_point: false,
    }]))
}

#[test]
fn lan_share_start_declined_confirmation_starts_no_listener() {
    use std::sync::{Arc, Mutex};

    use crate::commands::lan::{LanState, ShareConfirmPrompt};

    let captured_prompt: Arc<Mutex<Option<ShareConfirmPrompt>>> = Arc::new(Mutex::new(None));
    let prompt_sink = Arc::clone(&captured_prompt);
    let lan = LanState::with_overrides(
        Some(Arc::new(move |prompt: &ShareConfirmPrompt| {
            *prompt_sink.lock().unwrap() = Some(prompt.clone());
            false
        })),
        fake_lan_interface_provider(),
    );
    let h = Harness::in_dir_with_lan(tempfile::tempdir().unwrap(), lan);
    let doc = h.register("novel.txt", "chapter one");

    let interfaces = h.ok("lan_list_interfaces", json!({}));
    assert_eq!(interfaces.as_array().unwrap().len(), 1);
    assert_eq!(interfaces[0]["name"], "en0");
    assert_eq!(interfaces[0]["subnet"]["ip"], "192.168.42.10");

    let started = h.ok(
        "lan_share_start",
        json!({
            "input": {
                "documentIds": [doc["id"]],
                "positions": true,
                "bookmarks": false,
                "interfaceIp": null
            }
        }),
    );
    assert_eq!(
        started,
        Value::Null,
        "declining native confirmation must return null and start no listener (T-12)"
    );

    let prompt = captured_prompt.lock().unwrap().clone().unwrap();
    assert_eq!(prompt.book_count, 1);
    assert!(prompt.positions);
    assert!(!prompt.bookmarks);
    assert!(prompt.message().contains("Transfers are not encrypted."));

    let status = h.ok("lan_share_status", json!({}));
    assert_eq!(status["status"]["state"], "off");
    assert_eq!(status["address"], Value::Null);
    assert_eq!(status["pairingCode"], Value::Null);
}

#[test]
fn lan_ipc_rejects_loopback_hostnames_and_preserves_ipc_error_shape() {
    let h = Harness::new();

    // Production IPC must never allow loopback, hostnames, or public IPs (T-57).
    for address in [
        "127.0.0.1:49319",
        "localhost:49319",
        "example.com:49319",
        "8.8.8.8:49319",
    ] {
        let err = h
            .call(
                "lan_import_connect",
                json!({
                    "input": {
                        "address": address,
                        "code": "123456",
                        "operationId": "op-connect-1"
                    }
                }),
            )
            .unwrap_err();
        assert_eq!(err["code"], "lan_address_invalid", "address: {address}");
        assert_eq!(
            err.as_object().unwrap().len(),
            2,
            "IpcError must stay strictly {{ code, message }} (R3-07)"
        );
    }

    // Malformed pairing codes are rejected before any network call.
    let bad_code = h
        .call(
            "lan_import_connect",
            json!({
                "input": {
                    "address": "192.168.1.50:49319",
                    "code": "12ab56",
                    "operationId": null
                }
            }),
        )
        .unwrap_err();
    assert_eq!(bad_code["code"], "lan_auth_invalid");
    assert_eq!(bad_code.as_object().unwrap().len(), 2);

    // Every LAN command exercises the exact camelCase IPC payload contract.
    assert_eq!(
        h.ok("lan_share_status", json!({}))["status"]["state"],
        "off"
    );
    assert_eq!(
        h.call("lan_share_regenerate_code", json!({})).unwrap_err()["code"],
        "lan_auth_expired"
    );
    assert_eq!(h.ok("lan_share_stop", json!({}))["status"]["state"], "off");
    assert_eq!(
        h.ok("lan_share_disconnect_peer", json!({}))["status"]["state"],
        "off"
    );

    assert_eq!(
        h.call(
            "lan_import_catalog",
            json!({ "sessionId": "missing-session" })
        )
        .unwrap_err()["code"],
        "lan_auth_expired"
    );
    assert_eq!(
        h.call(
            "lan_import_plan",
            json!({
                "input": {
                    "sessionId": "missing-session",
                    "bookIds": ["a".repeat(64)],
                    "operationId": "op-plan-1"
                },
                "onProgress": "__CHANNEL__:1"
            }),
        )
        .unwrap_err()["code"],
        "lan_auth_expired"
    );
    assert_eq!(
        h.call(
            "lan_import_execute",
            json!({
                "input": {
                    "sessionId": "missing-session",
                    "planId": "missing-plan",
                    "decisions": [],
                    "operationId": "op-exec-1"
                },
                "onProgress": "__CHANNEL__:2"
            }),
        )
        .unwrap_err()["code"],
        "lan_auth_expired"
    );
    assert_eq!(
        h.ok("lan_import_cancel", json!({ "operationId": "unknown-op" })),
        false
    );
    assert_eq!(
        h.ok(
            "lan_import_disconnect",
            json!({ "sessionId": "missing-session" })
        ),
        Value::Null
    );
}

#[test]
fn lan_shutdown_all_cancels_active_receiver_operations() {
    let h = Harness::new();
    let lan = &h.app.state::<AppState>().lan;

    let (_guard_a, token_a) = lan.register_operation_for_tests("op-cancel-direct");
    let (_guard_b, token_b) = lan.register_operation_for_tests("op-cancel-shutdown");
    assert!(!token_a.is_cancelled());
    assert!(!token_b.is_cancelled());

    assert_eq!(
        h.ok(
            "lan_import_cancel",
            json!({ "operationId": "op-cancel-direct" })
        ),
        true
    );
    assert!(token_a.is_cancelled());
    assert!(!token_b.is_cancelled());

    // Simulates CloseRequested / ExitRequested / RunEvent::Exit teardown (`R3-05`).
    lan.shutdown_all();
    assert!(token_b.is_cancelled());
}

#[test]
fn lan_reused_operation_id_old_guard_drop_does_not_clear_new_operation() {
    let h = Harness::new();
    let lan = &h.app.state::<AppState>().lan;

    let (old_guard, old_token) = lan.register_operation_for_tests("shared-op-id");
    let (_new_guard, new_token) = lan.register_operation_for_tests("shared-op-id");
    assert!(
        old_token.is_cancelled(),
        "replacing an active operationId cancels the previous registration"
    );
    assert!(!new_token.is_cancelled());

    // Dropping the stale guard must NOT delete the newer registration.
    drop(old_guard);
    assert_eq!(
        h.ok(
            "lan_import_cancel",
            json!({ "operationId": "shared-op-id" })
        ),
        true
    );
    assert!(new_token.is_cancelled());
}

#[test]
fn lan_share_start_invalidated_by_shutdown_during_confirmation_binds_no_listener() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, mpsc};
    use std::time::Duration;

    use crate::commands::lan::{LanState, ShareConfirmPrompt};

    let (entered_tx, entered_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let release_rx = std::sync::Mutex::new(release_rx);
    let bind_calls = Arc::new(AtomicUsize::new(0));
    let bind_calls_for_hook = Arc::clone(&bind_calls);

    let lan = LanState::with_test_hooks(
        Some(Arc::new(move |_prompt: &ShareConfirmPrompt| {
            entered_tx.send(()).unwrap();
            release_rx
                .lock()
                .unwrap()
                .recv_timeout(Duration::from_secs(5))
                .expect("test should release blocked confirmer");
            true
        })),
        fake_lan_interface_provider(),
        Some(Arc::new(move |_ip| {
            bind_calls_for_hook.fetch_add(1, Ordering::SeqCst);
            Err(synapse_lan::LanError::BindFailed(
                "binder must not be called after shutdown".into(),
            ))
        })),
    );
    let h = Harness::in_dir_with_lan(tempfile::tempdir().unwrap(), lan);
    let doc = h.register("novel.txt", "chapter one");
    let doc_id = doc["id"].as_str().unwrap().to_owned();

    let window = h.window.clone();
    let worker = std::thread::spawn(move || {
        get_ipc_response(
            &window,
            InvokeRequest {
                cmd: "lan_share_start".into(),
                callback: CallbackFn(0),
                error: CallbackFn(1),
                url: LOCAL_ORIGIN.parse().unwrap(),
                body: InvokeBody::Json(json!({
                    "input": {
                        "documentIds": [doc_id],
                        "positions": true,
                        "bookmarks": true,
                        "interfaceIp": null
                    }
                })),
                headers: Default::default(),
                invoke_key: INVOKE_KEY.to_string(),
            },
        )
        .map(|body| body.deserialize::<Value>().unwrap())
    });

    entered_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("confirmer should be entered");

    // Simulate window close / app quit while confirmation dialog is open.
    h.app.state::<AppState>().lan.shutdown_all();
    release_tx.send(()).unwrap();

    let err = worker
        .join()
        .expect("start thread should not panic")
        .unwrap_err();
    assert_eq!(err["code"], "lan_cancelled");
    assert_eq!(
        bind_calls.load(Ordering::SeqCst),
        0,
        "bind_listener must not run once confirmation was invalidated by shutdown"
    );
    assert_eq!(
        h.ok("lan_share_status", json!({}))["status"]["state"],
        "off"
    );
}

#[test]
fn lan_share_start_rejects_concurrent_start_while_confirmation_is_pending() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, mpsc};
    use std::time::Duration;

    use crate::commands::lan::{LanState, ShareConfirmPrompt};

    let (entered_tx, entered_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let release_rx = std::sync::Mutex::new(release_rx);
    let confirm_entries = Arc::new(AtomicUsize::new(0));
    let confirm_entries_hook = Arc::clone(&confirm_entries);

    let lan = LanState::with_overrides(
        Some(Arc::new(move |_prompt: &ShareConfirmPrompt| {
            confirm_entries_hook.fetch_add(1, Ordering::SeqCst);
            let _ = entered_tx.send(());
            let _ = release_rx
                .lock()
                .unwrap()
                .recv_timeout(Duration::from_secs(5));
            false
        })),
        fake_lan_interface_provider(),
    );
    let h = Harness::in_dir_with_lan(tempfile::tempdir().unwrap(), lan);
    let doc = h.register("novel.txt", "chapter one");
    let doc_id = doc["id"].as_str().unwrap().to_owned();

    let window = h.window.clone();
    let doc_id_clone = doc_id.clone();
    let worker = std::thread::spawn(move || {
        get_ipc_response(
            &window,
            InvokeRequest {
                cmd: "lan_share_start".into(),
                callback: CallbackFn(0),
                error: CallbackFn(1),
                url: LOCAL_ORIGIN.parse().unwrap(),
                body: InvokeBody::Json(json!({
                    "input": {
                        "documentIds": [doc_id_clone],
                        "positions": true,
                        "bookmarks": false,
                        "interfaceIp": null
                    }
                })),
                headers: Default::default(),
                invoke_key: INVOKE_KEY.to_string(),
            },
        )
        .map(|body| body.deserialize::<Value>().unwrap())
    });

    entered_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("first start should enter confirmation");

    // Second concurrent Start must fail immediately without entering confirmer.
    let second_err = h
        .call(
            "lan_share_start",
            json!({
                "input": {
                    "documentIds": [doc_id],
                    "positions": true,
                    "bookmarks": false,
                    "interfaceIp": null
                }
            }),
        )
        .unwrap_err();
    assert_eq!(second_err["code"], "lan_session_busy");

    release_tx.send(()).unwrap();
    let first_res = worker.join().unwrap().unwrap();
    assert_eq!(first_res, Value::Null);
    assert_eq!(
        confirm_entries.load(Ordering::SeqCst),
        1,
        "only the first concurrent Start may enter native confirmation"
    );
}

#[test]
fn lan_share_stop_reports_stopped_by_user_blocks_start_while_stopping_and_releases_port() {
    use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
    use std::sync::Arc;

    use crate::commands::lan::{LanState, ShareConfirmPrompt};

    let lan = LanState::with_test_hooks(
        Some(Arc::new(|_prompt: &ShareConfirmPrompt| true)),
        fake_lan_interface_provider(),
        Some(Arc::new(|_ip| {
            let std_listener = std::net::TcpListener::bind(SocketAddr::V4(SocketAddrV4::new(
                Ipv4Addr::LOCALHOST,
                0,
            )))
            .map_err(|err| synapse_lan::LanError::BindFailed(err.to_string()))?;
            std_listener
                .set_nonblocking(true)
                .map_err(|err| synapse_lan::LanError::BindFailed(err.to_string()))?;
            let SocketAddr::V4(local_addr) = std_listener
                .local_addr()
                .map_err(|err| synapse_lan::LanError::BindFailed(err.to_string()))?
            else {
                return Err(synapse_lan::LanError::BindFailed("expected ipv4".into()));
            };
            let listener = tokio::net::TcpListener::from_std(std_listener)
                .map_err(|err| synapse_lan::LanError::BindFailed(err.to_string()))?;
            Ok(synapse_lan::BoundListener {
                listener,
                local_addr,
            })
        })),
    );
    let h = Harness::in_dir_with_lan(tempfile::tempdir().unwrap(), lan);
    let doc = h.register("novel.txt", "chapter one");

    let started = h.ok(
        "lan_share_start",
        json!({
            "input": {
                "documentIds": [doc["id"]],
                "positions": true,
                "bookmarks": true,
                "interfaceIp": null
            }
        }),
    );
    assert_eq!(started["status"]["state"], "listening");
    let bound_addr: SocketAddrV4 = started["address"].as_str().unwrap().parse().unwrap();

    // Stop must report `stoppedByUser` (not `sessionEnded`) and release the socket.
    let stopped = h.ok("lan_share_stop", json!({}));
    assert_eq!(stopped["status"]["state"], "off");
    assert_eq!(stopped["lastStopReason"], "stoppedByUser");

    // Port must be immediately rebindable once `lan_share_stop` returns.
    let rebound = std::net::TcpListener::bind(SocketAddr::V4(bound_addr))
        .expect("port should be released after lan_share_stop returns");
    drop(rebound);

    // While in `Stopping` phase, a new `lan_share_start` must be rejected with `lan_session_busy`.
    h.app.state::<AppState>().lan.set_stopping_for_tests();
    let during_stop = h
        .call(
            "lan_share_start",
            json!({
                "input": {
                    "documentIds": [doc["id"]],
                    "positions": true,
                    "bookmarks": true,
                    "interfaceIp": null
                }
            }),
        )
        .unwrap_err();
    assert_eq!(during_stop["code"], "lan_session_busy");
    h.app.state::<AppState>().lan.clear_stopping_for_tests();
}

#[test]
fn lan_closing_rejects_late_share_start_and_import_connect_during_close_flush() {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use crate::commands::lan::{LanState, ShareConfirmPrompt};

    let confirm_calls = Arc::new(AtomicUsize::new(0));
    let confirm_calls_hook = Arc::clone(&confirm_calls);
    let bind_calls = Arc::new(AtomicUsize::new(0));
    let bind_calls_hook = Arc::clone(&bind_calls);

    let lan = LanState::with_test_hooks(
        Some(Arc::new(move |_prompt: &ShareConfirmPrompt| {
            confirm_calls_hook.fetch_add(1, Ordering::SeqCst);
            true
        })),
        fake_lan_interface_provider(),
        Some(Arc::new(move |_ip| {
            bind_calls_hook.fetch_add(1, Ordering::SeqCst);
            Err(synapse_lan::LanError::BindFailed(
                "must never bind once window is closing".into(),
            ))
        })),
    );
    let h = Harness::in_dir_with_lan(tempfile::tempdir().unwrap(), lan);
    let doc = h.register("novel.txt", "chapter one");

    // Simulate `WindowEvent::CloseRequested`: start close flush and latch LAN closing.
    let coordinator = h.app.state::<CloseFlushCoordinator>();
    assert!(matches!(
        coordinator.begin_close(),
        CloseDecision::StartFlush(_)
    ));
    h.app.state::<AppState>().lan.shutdown_all();

    // Late `lan_share_start` during close-flush must fail immediately without
    // opening the native confirmation dialog or binding any socket.
    let start_err = h
        .call(
            "lan_share_start",
            json!({
                "input": {
                    "documentIds": [doc["id"]],
                    "positions": true,
                    "bookmarks": true,
                    "interfaceIp": null
                }
            }),
        )
        .unwrap_err();
    assert_eq!(start_err["code"], "lan_cancelled");
    assert_eq!(confirm_calls.load(Ordering::SeqCst), 0);
    assert_eq!(bind_calls.load(Ordering::SeqCst), 0);

    // Late `lan_import_connect` during close-flush must also fail immediately
    // with `lan_cancelled` before attempting any TCP connect / pair.
    let connect_err = h
        .call(
            "lan_import_connect",
            json!({
                "input": {
                    "address": "192.168.42.99:49319",
                    "code": "123456",
                    "operationId": "late-connect-op"
                }
            }),
        )
        .unwrap_err();
    assert_eq!(connect_err["code"], "lan_cancelled");

    // Cleanup commands (`lan_share_stop`, `lan_import_cancel`, `lan_import_disconnect`)
    // remain callable during closing.
    assert_eq!(h.ok("lan_share_stop", json!({}))["status"]["state"], "off");
    assert_eq!(
        h.ok(
            "lan_import_cancel",
            json!({ "operationId": "late-connect-op" })
        ),
        false
    );
    assert_eq!(
        h.ok(
            "lan_import_disconnect",
            json!({ "sessionId": "any-session" })
        ),
        Value::Null
    );
}

#[test]
fn lan_recent_addresses_and_trusted_receivers_ipc_contract_and_secret_isolation() {
    let dir = tempfile::tempdir().unwrap();
    let h = Harness::in_dir(dir);

    assert_eq!(
        h.ok("lan_import_list_recent_addresses", json!({})),
        json!([])
    );
    assert_eq!(h.ok("lan_import_has_saved_pairings", json!({})), false);
    assert_eq!(
        h.ok("lan_share_list_trusted_receivers", json!({})),
        json!([])
    );

    // Code-free connect with no saved pairings returns `lan_code_required` and adds no address history.
    let no_code_err = h
        .call(
            "lan_import_connect",
            json!({
                "input": {
                    "address": "192.168.1.42:49320",
                    "code": null,
                    "operationId": "op-no-code"
                }
            }),
        )
        .unwrap_err();
    assert_eq!(no_code_err["code"], "lan_code_required");
    assert_eq!(
        h.ok("lan_import_list_recent_addresses", json!({})),
        json!([])
    );

    // Invalid/loopback address still fails with `lan_address_invalid` even when `code` is null.
    let loopback_no_code = h
        .call(
            "lan_import_connect",
            json!({
                "input": {
                    "address": "127.0.0.1:49319",
                    "code": null,
                    "operationId": null
                }
            }),
        )
        .unwrap_err();
    assert_eq!(loopback_no_code["code"], "lan_address_invalid");

    // Seed recent addresses and trusted receiver records directly in core DB and verify IPC JSON.
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    {
        let state = h.app.state::<AppState>();
        let mut db = state.database().unwrap();
        db.record_lan_recent_source_address("192.168.1.42:49319", "192.168.1.42")
            .unwrap();
        db.record_lan_recent_source_address("192.168.1.50:49321", "192.168.1.50:49321")
            .unwrap();
        db.upsert_lan_trusted_receiver(
            "pair-ipc-1",
            "receiver-uuid-abc123",
            "top-secret-hmac-key-must-never-cross-ipc",
            7,
            "192.168.1.88",
            now_ms,
        )
        .unwrap();
        db.upsert_lan_saved_source_pairing(
            "source-uuid-1",
            "pair-rx-1",
            "local-dev-1",
            "receiver-secret-must-never-cross-ipc",
            now_ms,
        )
        .unwrap();
    }

    assert_eq!(h.ok("lan_import_has_saved_pairings", json!({})), true);
    let recent = h.ok("lan_import_list_recent_addresses", json!({}));
    let recent_arr = recent.as_array().unwrap();
    assert_eq!(recent_arr.len(), 2);
    assert_eq!(recent_arr[0]["address"], "192.168.1.50:49321");
    assert_eq!(recent_arr[1]["address"], "192.168.1.42");
    assert!(!recent.to_string().contains("secret"));

    // Trusted receiver IPC JSON exposes controls and NEVER leaks any private keys or secrets.
    let trusted = h.ok("lan_share_list_trusted_receivers", json!({}));
    let trusted_json = trusted.to_string();
    assert!(!trusted_json.contains("top-secret-hmac-key"));
    assert!(!trusted_json.contains("secret"));
    assert!(!trusted_json.contains("privateKey"));
    let first = &trusted.as_array().unwrap()[0];
    assert_eq!(first["pairingId"], "pair-ipc-1");
    assert_eq!(first["allowCodeFreeReconnect"], false);
    assert_eq!(first["retentionDays"], 7);
    assert_eq!(first["lastPeerIp"], "192.168.1.88");

    // Partial patch: changing retentionDays alone preserves allowCodeFreeReconnect = false
    // and NEVER starts any listener.
    let retention_only = h.ok(
        "lan_share_update_trusted_receiver",
        json!({
            "input": {
                "pairingId": "pair-ipc-1",
                "retentionDays": 30
            }
        }),
    );
    assert_eq!(retention_only["allowCodeFreeReconnect"], false);
    assert_eq!(retention_only["retentionDays"], 30);
    assert!(!retention_only.to_string().contains("secret"));
    assert_eq!(
        h.ok("lan_share_status", json!({}))["status"]["state"],
        "off",
        "managing trusted devices must never start the LAN listener"
    );

    // Partial patch: toggling allowCodeFreeReconnect alone preserves retentionDays = 30.
    let allow_only = h.ok(
        "lan_share_update_trusted_receiver",
        json!({
            "input": {
                "pairingId": "pair-ipc-1",
                "allowCodeFreeReconnect": true
            }
        }),
    );
    assert_eq!(allow_only["allowCodeFreeReconnect"], true);
    assert_eq!(allow_only["retentionDays"], 30);

    // Empty partial patch is rejected by core.
    let empty_patch = h
        .call(
            "lan_share_update_trusted_receiver",
            json!({
                "input": {
                    "pairingId": "pair-ipc-1"
                }
            }),
        )
        .unwrap_err();
    assert_eq!(empty_patch["code"], "lan_pairing_invalid");

    // Invalid retentionDays rejected by core.
    let bad_retention = h
        .call(
            "lan_share_update_trusted_receiver",
            json!({
                "input": {
                    "pairingId": "pair-ipc-1",
                    "retentionDays": 0
                }
            }),
        )
        .unwrap_err();
    assert_eq!(bad_retention["code"], "lan_pairing_invalid");

    // `lan_import_catalog` accepts optional `operationId` matching `lan_import_connect`.
    let catalog_err = h
        .call(
            "lan_import_catalog",
            json!({
                "sessionId": "missing-session",
                "operationId": "shared-connect-op"
            }),
        )
        .unwrap_err();
    assert_eq!(catalog_err["code"], "lan_auth_expired");

    // `lan_import_commit_recent_address` accepts `{ sessionId, operationId }` and returns `false`
    // for unknown sessions or blank operation IDs without mutating history.
    assert_eq!(
        h.ok(
            "lan_import_commit_recent_address",
            json!({
                "sessionId": "missing-session",
                "operationId": "shared-connect-op"
            }),
        ),
        false
    );
    assert_eq!(
        h.ok(
            "lan_import_commit_recent_address",
            json!({
                "sessionId": "missing-session",
                "operationId": "   "
            }),
        ),
        false
    );

    // Forgetting deletes the pairing record.
    assert_eq!(
        h.ok(
            "lan_share_forget_trusted_receiver",
            json!({ "pairingId": "pair-ipc-1" })
        ),
        true
    );
    assert_eq!(
        h.ok("lan_share_list_trusted_receivers", json!({})),
        json!([])
    );
}

#[test]
fn lan_per_book_commit_grants_book1_before_book2_and_keeps_part_out_of_scope() {
    use synapse_core::domain::DocumentFormat;
    use synapse_core::fs_reader::hash_file;

    use crate::commands::lan::grant_committed_book;

    let h = Harness::new();
    let library = h
        .app
        .state::<AppState>()
        .database()
        .unwrap()
        .managed_library()
        .cloned()
        .unwrap();

    // Prepare two books' bytes and hashes.
    let b1_src = h.dir.path().join("src1.txt");
    let b2_src = h.dir.path().join("src2.txt");
    std::fs::write(&b1_src, b"First synced book content").unwrap();
    std::fs::write(&b2_src, b"Second synced book content").unwrap();
    let h1 = hash_file(&b1_src).unwrap();
    let h2 = hash_file(&b2_src).unwrap();

    // Stage and publish Book 1, then commit it into SQLite.
    let mut staged1 = library
        .begin_stage(DocumentFormat::Txt, "txt", &h1, 25)
        .unwrap();
    let part1 = staged1.part_path().to_path_buf();
    assert!(
        !h.asset_allowed(&part1),
        ".part file must never be in asset scope"
    );
    staged1.write_chunk(b"First synced book content").unwrap();
    let published1 = staged1.finish().unwrap();

    let import1 = h
        .app
        .state::<AppState>()
        .database()
        .unwrap()
        .import_document(&published1, &h1, "Book One", DocumentFormat::Txt)
        .unwrap();
    let doc1 = import1.document().clone();

    // Book 2 is still in-flight in `sync-staging/` as a `.part` file.
    let mut staged2 = library
        .begin_stage(DocumentFormat::Txt, "txt", &h2, 26)
        .unwrap();
    let part2 = staged2.part_path().to_path_buf();
    staged2.write_chunk(b"Second synced").unwrap();

    // Before commit callback runs, Book 1's published file is not yet granted.
    assert!(!h.asset_allowed(&published1));

    // Commit callback runs BEFORE `BookCompleted` emits (`R2-07`).
    grant_committed_book(
        h.app.handle(),
        &synapse_lan::BookCommitEvent {
            book_id: h1.clone(),
            document: doc1,
            file_result: Some(import1),
            position_replaced: false,
            inserted_bookmarks: Vec::new(),
            restored_to_recent: false,
        },
    );

    // At the moment Book 1's `BookCompleted` is emitted (while Book 2 is still
    // downloading into `part2`), Book 1 has exact-file grant and Book 2's `.part`
    // remains outside the asset scope (`R2-07`, `S-11`).
    assert!(
        h.asset_allowed(&published1),
        "Book 1 must be granted before BookCompleted while Book 2 is still in flight"
    );
    assert!(
        !h.asset_allowed(&part2),
        "Book 2's in-flight .part file must stay outside asset scope"
    );
    assert!(
        !h.asset_allowed(&library.staging_dir()),
        "sync-staging directory must never be in asset scope"
    );

    staged2.cancel();
}

#[test]
fn startup_reconcile_runs_only_under_sole_connection_lock() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("test.sqlite3");
    let staging = dir.path().join("sync-staging");
    std::fs::create_dir_all(&staging).unwrap();

    // First launch is sole connection -> cleans up stale `.part` file.
    let stale_part = staging.join("stale.part");
    std::fs::write(&stale_part, b"orphan").unwrap();
    let first = AppState::open(&db_path).unwrap();
    assert!(first.database().unwrap().is_sole_connection());
    assert!(!stale_part.exists());

    // While first instance is alive, another `.part` appears; second concurrent
    // instance must NOT acquire sole-connection reconcile (`R3-01`, `T-19`).
    let live_part = staging.join("in-progress.part");
    std::fs::write(&live_part, b"active-download").unwrap();
    let second = AppState::open(&db_path).unwrap();
    assert!(!second.database().unwrap().is_sole_connection());
    assert!(live_part.exists());

    // Once both instances exit, the next sole launch reconciles the orphan.
    drop(second);
    drop(first);
    let third = AppState::open(&db_path).unwrap();
    assert!(third.database().unwrap().is_sole_connection());
    assert!(!live_part.exists());
}

#[test]
fn macos_info_plist_declares_local_network_usage_without_bonjour() {
    let plist = include_str!("../Info.plist");
    assert!(
        plist.contains("<key>NSLocalNetworkUsageDescription</key>"),
        "Info.plist must declare NSLocalNetworkUsageDescription (T-44, UA-6)"
    );
    assert!(
        !plist.contains("NSBonjourServices"),
        "V1 uses no mDNS/Bonjour discovery; Info.plist must not declare NSBonjourServices"
    );
}

#[test]
fn macos_bundle_config_enforces_hardened_runtime_without_personal_identity() {
    let config: Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
    let bundle = &config["bundle"];
    assert_eq!(bundle["targets"], json!(["app", "dmg"]));
    let macos = &bundle["macOS"];
    assert_eq!(macos["hardenedRuntime"], Value::Bool(true));
    assert!(
        matches!(macos.get("signingIdentity"), None | Some(Value::Null)),
        "signingIdentity must come from APPLE_SIGNING_IDENTITY or APPLE_CERTIFICATE, not a hardcoded personal identity"
    );
    assert!(
        matches!(macos.get("entitlements"), None | Some(Value::Null)),
        "hardenedRuntime should run without custom exception entitlements unless proven necessary"
    );
}

#[test]
fn create_card_for_annotation_round_trips_over_ipc() {
    let h = Harness::new();
    let document = h.register("book.txt", "hello world again");
    let notebook = h.ok("create_notebook", json!({ "title": "Study" }));

    let first = h.ok(
        "create_annotation",
        json!({ "input": {
            "documentId": document["id"],
            "notebookId": notebook["id"],
            "anchor": { "format": "txt", "startByteOffset": 0, "endByteOffset": 5, "lineIndex": 0 },
            "excerptText": "hello",
            "excerptImagePng": null,
            "note": "First note\nLine two",
            "color": "#fde047",
            "style": "highlight",
        }}),
    );
    let second = h.ok(
        "create_annotation",
        json!({ "input": {
            "documentId": document["id"],
            "notebookId": notebook["id"],
            "anchor": { "format": "txt", "startByteOffset": 6, "endByteOffset": 11, "lineIndex": 0 },
            "excerptText": "world",
            "excerptImagePng": null,
            "note": null,
            "color": "#86efac",
            "style": "underline",
        }}),
    );

    let root = h.ok(
        "create_card_for_annotation",
        json!({ "input": {
            "annotationId": first["id"],
            "notebookId": notebook["id"],
            "parentNodeId": null,
            "posX": 12.5,
            "posY": 34.5,
        }}),
    );
    assert_eq!(root["card"]["title"], "hello");
    assert_eq!(root["card"]["markdownNotes"], "First note\nLine two");
    assert_eq!(root["card"]["annotationIds"], json!([first["id"]]));
    assert_eq!(root["node"]["posX"], 12.5);
    assert_eq!(root["node"]["posY"], 34.5);
    assert_eq!(root["edge"], Value::Null);

    let child = h.ok(
        "create_card_for_annotation",
        json!({ "input": {
            "annotationId": second["id"],
            "notebookId": notebook["id"],
            "parentNodeId": root["node"]["id"],
            "posX": 300.0,
            "posY": 34.5,
        }}),
    );
    assert_eq!(child["card"]["title"], "world");
    assert_eq!(child["card"]["markdownNotes"], "");
    assert_eq!(child["edge"]["sourceNodeId"], root["node"]["id"]);
    assert_eq!(child["edge"]["targetNodeId"], child["node"]["id"]);

    // No duplicate annotations created.
    let graph = h.ok(
        "load_notebook_graph",
        json!({ "notebookId": notebook["id"] }),
    );
    assert_eq!(graph["annotations"].as_array().unwrap().len(), 2);
    assert_eq!(graph["cards"].as_array().unwrap().len(), 2);

    // Duplicate promotion is rejected cleanly with `invalid_graph`.
    let dup_err = h
        .call(
            "create_card_for_annotation",
            json!({ "input": {
                "annotationId": first["id"],
                "notebookId": notebook["id"],
                "parentNodeId": null,
                "posX": 0.0,
                "posY": 0.0,
            }}),
        )
        .unwrap_err();
    assert_eq!(dup_err["code"], "invalid_graph");

    // Unknown annotation returns `not_found`.
    let missing_err = h
        .call(
            "create_card_for_annotation",
            json!({ "input": {
                "annotationId": "missing",
                "notebookId": notebook["id"],
                "parentNodeId": null,
                "posX": 0.0,
                "posY": 0.0,
            }}),
        )
        .unwrap_err();
    assert_eq!(missing_err["code"], "not_found");

    // Soft-delete and restore still reconnect the card link.
    h.ok("delete_annotation", json!({ "annotationId": first["id"] }));
    let restored = h.ok("restore_annotation", json!({ "annotationId": first["id"] }));
    assert_eq!(restored["cards"][0]["id"], root["card"]["id"]);
    assert_eq!(restored["cards"][0]["annotationIds"], json!([first["id"]]));
}

#[test]
fn create_card_round_trips_over_ipc() {
    let h = Harness::new();
    let document = h.register("habits.txt", "Cue, craving, response, reward.");
    let notebook = h.ok("create_notebook", json!({ "title": "Habits" }));

    let own = h.ok(
        "create_card",
        json!({ "input": {
            "notebookId": notebook["id"],
            "title": "Why do habits stick?",
            "parentNodeId": null,
            "posX": 140.0,
            "posY": 90.0,
        }}),
    );
    assert_eq!(own["card"]["title"], "Why do habits stick?");
    assert_eq!(own["card"]["origin"], "own");
    assert_eq!(own["card"]["annotationIds"], json!([]));
    assert_eq!(own["node"]["parentNodeId"], Value::Null);
    assert_eq!(own["node"]["posX"], 140.0);
    assert_eq!(own["node"]["posY"], 90.0);
    assert_eq!(own["edge"], Value::Null);

    let nested = h.ok(
        "create_card",
        json!({ "input": {
            "notebookId": notebook["id"],
            "title": "Cue-response loop",
            "parentNodeId": own["node"]["id"],
            "posX": 460.0,
            "posY": 90.0,
        }}),
    );
    assert_eq!(nested["card"]["origin"], "own");
    assert_eq!(nested["node"]["parentNodeId"], own["node"]["id"]);
    assert_eq!(nested["edge"]["sourceNodeId"], own["node"]["id"]);
    assert_eq!(nested["edge"]["targetNodeId"], nested["node"]["id"]);

    // Nest an excerpt under the own card and check origin distinction on graph load.
    let excerpt = h.ok(
        "create_excerpt",
        json!({ "input": {
            "documentId": document["id"],
            "notebookId": notebook["id"],
            "anchor": { "format": "txt", "startByteOffset": 0, "endByteOffset": 12, "lineIndex": 0 },
            "excerptText": "Cue, craving",
            "excerptImagePng": null,
            "color": "#fde047",
            "parentNodeId": own["node"]["id"],
            "posX": 460.0,
            "posY": 230.0,
        }}),
    );
    assert_eq!(excerpt["card"]["origin"], "excerpt");

    let graph = h.ok(
        "load_notebook_graph",
        json!({ "notebookId": notebook["id"] }),
    );
    let cards = graph["cards"].as_array().unwrap();
    assert_eq!(cards.len(), 3);
    assert_eq!(
        cards.iter().find(|c| c["id"] == own["card"]["id"]).unwrap()["origin"],
        "own"
    );
    assert_eq!(
        cards
            .iter()
            .find(|c| c["id"] == excerpt["card"]["id"])
            .unwrap()["origin"],
        "excerpt"
    );

    // Delete and Undo restore preserves `origin: "own"`.
    h.ok("delete_card", json!({ "cardId": own["card"]["id"] }));
    let restored = h.ok("restore_card", json!({ "cardId": own["card"]["id"] }));
    assert_eq!(restored["card"]["origin"], "own");
    assert_eq!(restored["reparentedChildren"].as_array().unwrap().len(), 2);

    // Validation errors match core codes.
    let blank_err = h
        .call(
            "create_card",
            json!({ "input": {
                "notebookId": notebook["id"],
                "title": "   ",
                "parentNodeId": null,
                "posX": 0.0,
                "posY": 0.0,
            }}),
        )
        .unwrap_err();
    assert_eq!(blank_err["code"], "invalid_graph");

    let missing_nb_err = h
        .call(
            "create_card",
            json!({ "input": {
                "notebookId": "missing",
                "title": "Topic",
                "parentNodeId": null,
                "posX": 0.0,
                "posY": 0.0,
            }}),
        )
        .unwrap_err();
    assert_eq!(missing_nb_err["code"], "not_found");
}

#[test]
fn delete_edge_and_restore_edge_round_trip_over_ipc() {
    let h = Harness::new();
    let doc = h.register("notes.txt", "parent child peer");
    let notebook = h.ok("create_notebook", json!({ "title": "Study" }));

    let parent = h.excerpt(&doc, &notebook, None);
    let child = h.excerpt(&doc, &notebook, Some(&parent["node"]));
    let peer = h.excerpt(&doc, &notebook, None);

    // Cross-link delete and restore round-trips without altering parentNodeId.
    let cross = h.ok(
        "create_edge",
        json!({
            "notebookId": notebook["id"],
            "sourceNodeId": child["node"]["id"],
            "targetNodeId": peer["node"]["id"],
            "label": "supports",
        }),
    );
    let deleted_cross = h.ok("delete_edge", json!({ "edgeId": cross["id"] }));
    assert_eq!(deleted_cross["edgeId"], cross["id"]);
    assert_eq!(deleted_cross["unnestedNodeId"], Value::Null);

    let missing_cross = h
        .call("delete_edge", json!({ "edgeId": cross["id"] }))
        .unwrap_err();
    assert_eq!(missing_cross["code"], "not_found");

    let restored_cross = h.ok("restore_edge", json!({ "edgeId": cross["id"] }));
    assert_eq!(restored_cross["edge"], cross);
    assert_eq!(restored_cross["reparentedNode"], Value::Null);

    let already_restored = h
        .call("restore_edge", json!({ "edgeId": cross["id"] }))
        .unwrap_err();
    assert_eq!(already_restored["code"], "not_found");

    // Nesting-link delete clears target's parentNodeId; restore re-attaches both.
    let nesting_edge = &child["edge"];
    let deleted_nesting = h.ok("delete_edge", json!({ "edgeId": nesting_edge["id"] }));
    assert_eq!(deleted_nesting["edgeId"], nesting_edge["id"]);
    assert_eq!(deleted_nesting["unnestedNodeId"], child["node"]["id"]);

    let graph_after_unnest = h.ok(
        "load_notebook_graph",
        json!({ "notebookId": notebook["id"] }),
    );
    let unnested = graph_after_unnest["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|n| n["id"] == child["node"]["id"])
        .unwrap();
    assert_eq!(unnested["parentNodeId"], Value::Null);

    let restored_nesting = h.ok("restore_edge", json!({ "edgeId": nesting_edge["id"] }));
    assert_eq!(restored_nesting["edge"], *nesting_edge);
    assert_eq!(
        restored_nesting["reparentedNode"]["parentNodeId"],
        parent["node"]["id"]
    );

    // Re-linking the same endpoints before Undo reuses the existing edge, restores
    // recoverable nesting hierarchy, and consumes the old snapshot.
    h.ok("delete_edge", json!({ "edgeId": cross["id"] }));
    let replacement_cross = h.ok(
        "create_edge",
        json!({
            "notebookId": notebook["id"],
            "sourceNodeId": child["node"]["id"],
            "targetNodeId": peer["node"]["id"],
            "label": null,
        }),
    );
    let reused_cross = h.ok("restore_edge", json!({ "edgeId": cross["id"] }));
    assert_eq!(reused_cross["edge"], replacement_cross);
    assert_eq!(reused_cross["reparentedNode"], Value::Null);
    assert_eq!(
        h.call("restore_edge", json!({ "edgeId": cross["id"] }))
            .unwrap_err()["code"],
        "not_found"
    );

    h.ok("delete_edge", json!({ "edgeId": nesting_edge["id"] }));
    let replacement_nesting = h.ok(
        "create_edge",
        json!({
            "notebookId": notebook["id"],
            "sourceNodeId": parent["node"]["id"],
            "targetNodeId": child["node"]["id"],
            "label": null,
        }),
    );
    let reused_nesting = h.ok("restore_edge", json!({ "edgeId": nesting_edge["id"] }));
    assert_eq!(reused_nesting["edge"], replacement_nesting);
    assert_eq!(
        reused_nesting["reparentedNode"]["parentNodeId"],
        parent["node"]["id"]
    );
    assert_eq!(
        h.call("restore_edge", json!({ "edgeId": nesting_edge["id"] }))
            .unwrap_err()["code"],
        "not_found"
    );
    let graph_after_reused = h.ok(
        "load_notebook_graph",
        json!({ "notebookId": notebook["id"] }),
    );
    let same_dir_nesting = graph_after_reused["edges"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| {
            e["sourceNodeId"] == parent["node"]["id"] && e["targetNodeId"] == child["node"]["id"]
        })
        .count();
    assert_eq!(same_dir_nesting, 1);
}

#[test]
fn restore_bookmark_and_reanchor_excerpt_text_round_trip_over_ipc() {
    let h = Harness::new();
    let doc = h.register("drift-ipc.txt", "alpha\n");
    let doc_id = doc["id"].as_str().unwrap().to_owned();
    let doc_hash = doc["fileHash"].as_str().unwrap().to_owned();
    let txt_path = std::path::PathBuf::from(doc["filePath"].as_str().unwrap());
    let notebook = h.ok("create_notebook", json!({ "title": "Study" }));

    let ann = h.ok(
        "create_annotation",
        json!({
            "input": {
                "documentId": doc_id,
                "notebookId": notebook["id"],
                "anchor": { "format": "txt", "startByteOffset": 0, "endByteOffset": 5, "lineIndex": 0 },
                "excerptText": "alpha",
                "excerptImagePng": null,
                "note": null,
                "color": "#fde047",
                "style": "highlight",
                "locationLabel": "Line 1",
                "expectedFileHash": doc_hash,
            }
        }),
    );
    let bm = h.ok(
        "create_bookmark",
        json!({
            "input": {
                "documentId": doc_id,
                "anchor": { "format": "txt", "startByteOffset": 0, "endByteOffset": 5, "lineIndex": 0 },
                "label": "Line 1 · alpha",
            }
        }),
    );
    assert_eq!(bm["sourceFileHash"], doc_hash);

    // Relink to updated bytes ("Alpha\n").
    std::fs::write(&txt_path, "Alpha\n").unwrap();
    let relinked = h
        .app
        .state::<AppState>()
        .database()
        .unwrap()
        .relink_document(&doc_id, &txt_path)
        .unwrap();
    assert!(relinked.content_changed);
    let new_hash = relinked.document.file_hash;

    // Stale cross-version bookmark creation with old expectedFileHash is rejected over IPC (#181).
    let stale_bm_err = h
        .call(
            "create_bookmark",
            json!({
                "input": {
                    "documentId": doc_id,
                    "anchor": { "format": "txt", "startByteOffset": 0, "endByteOffset": 5, "lineIndex": 0 },
                    "label": "Line 1 · stale",
                    "expectedFileHash": doc_hash,
                }
            }),
        )
        .unwrap_err();
    assert_eq!(stale_bm_err["code"], "invalid_anchor");

    // Delete & restore drifted bookmark over IPC: restores original id and original sourceFileHash!
    h.ok("delete_bookmark", json!({ "bookmarkId": bm["id"] }));
    let restored_bm = h.ok("restore_bookmark", json!({ "bookmarkId": bm["id"] }));
    assert_eq!(restored_bm["id"], bm["id"]);
    assert_eq!(restored_bm["sourceFileHash"], doc_hash);

    // Re-anchor with explicit replacement excerptText over IPC.
    let reanchored = h.ok(
        "reanchor_annotation",
        json!({
            "input": {
                "annotationId": ann["id"],
                "anchor": { "format": "txt", "startByteOffset": 0, "endByteOffset": 5, "lineIndex": 0 },
                "locationLabel": "Line 1",
                "expectedFileHash": new_hash,
                "excerptText": "Alpha",
            }
        }),
    );
    assert_eq!(reanchored["excerptText"], "Alpha");
    assert_eq!(reanchored["sourceFileHash"], new_hash);
}

#[test]
fn export_notebook_markdown_command_handles_success_cancel_and_errors() {
    let h = Harness::new();
    let doc = h.register("notes.txt", "First quote in notes.");
    let notebook = h.ok("create_notebook", json!({ "title": "Export: Test/1" }));
    let notebook_id = notebook["id"].as_str().unwrap();
    let created = h.excerpt(&doc, &notebook, None);
    h.ok(
        "update_card",
        json!({
            "cardId": created["card"]["id"],
            "patch": {
                "title": "Main Idea",
                "markdownNotes": "    indented body  ",
                "tags": ["export"],
            }
        }),
    );

    // 1. Real Tauri IPC dispatch rejects unknown notebookId with `not_found`
    //    before opening any native save dialog.
    let missing_err = h
        .call(
            "export_notebook_markdown",
            json!({ "notebookId": "missing" }),
        )
        .unwrap_err();
    assert_eq!(missing_err["code"], "not_found");

    // 2. User cancels native save panel -> returns Ok(None) and writes nothing.
    let export_dir = tempfile::tempdir().unwrap();
    let mut suggested_name = String::new();
    let cancelled = crate::commands::db::export_notebook_markdown_with_picker(
        &h.app,
        notebook_id,
        |default_name| {
            suggested_name = default_name.to_owned();
            Ok(None)
        },
    )
    .unwrap();
    assert_eq!(suggested_name, "Export- Test-1.md");
    assert_eq!(cancelled, None);
    assert_eq!(std::fs::read_dir(export_dir.path()).unwrap().count(), 0);

    // 3. Successful export writes the file and serializes camelCase summary.
    let target = export_dir.path().join("export-test.md");
    let summary =
        crate::commands::db::export_notebook_markdown_with_picker(&h.app, notebook_id, |_| {
            Ok(Some(target.clone()))
        })
        .unwrap()
        .expect("expected export summary");
    let wire = serde_json::to_value(&summary).unwrap();
    assert_eq!(
        wire,
        json!({
            "cardCount": 1,
            "excerptCount": 1,
            "captureCount": 0,
        })
    );
    let written = std::fs::read_to_string(&target).unwrap();
    assert!(written.contains("# Export: Test/1"));
    assert!(written.contains("## Main Idea"));
    assert!(written.contains("Tags: #export"));
    assert!(written.contains("    indented body  "));

    // 4. Write failure (target is a directory) surfaces `io` IpcError.
    let blocked = export_dir.path().join("blocked.md");
    std::fs::create_dir(&blocked).unwrap();
    let io_err =
        crate::commands::db::export_notebook_markdown_with_picker(&h.app, notebook_id, |_| {
            Ok(Some(blocked.clone()))
        })
        .unwrap_err();
    let io_wire = serde_json::to_value(&io_err).unwrap();
    assert_eq!(io_wire["code"], "io");
}

/// Issue #214: reopening a registered file edited in place (via Open or drop)
/// returns the existing document with its original hash intact, and relinking
/// removes empty duplicates while protecting duplicates that hold records.
#[test]
fn reopening_edited_file_and_relink_collisions_over_ipc() {
    let h = Harness::new();
    let doc = h.register("notes.md", "original notes");
    let doc_id = doc["id"].as_str().unwrap();
    let original_hash = doc["fileHash"].as_str().unwrap();
    let notebook = h.ok("create_notebook", json!({ "title": "Study" }));
    let excerpt = h.excerpt(&doc, &notebook, None);

    // Edit in place and reopen via both `register_and_grant` (Open) and `register_dropped_paths` (drop).
    let notes_path = h.dir.path().join("notes.md");
    std::fs::write(&notes_path, "edited notes v2").unwrap();

    let reopened_pick = register_and_grant(h.app.handle(), &notes_path).unwrap();
    assert_eq!(reopened_pick.id, doc_id);
    assert_eq!(reopened_pick.file_hash, original_hash);

    let dropped = register_dropped_paths(h.app.handle(), std::slice::from_ref(&notes_path));
    assert!(dropped.errors.is_empty());
    assert_eq!(dropped.documents.len(), 1);
    assert_eq!(dropped.documents[0].id, doc_id);
    assert_eq!(dropped.documents[0].file_hash, original_hash);

    let docs = h.ok("list_documents", json!({}));
    assert_eq!(docs.as_array().unwrap().len(), 1);

    let status = h.ok("verify_document_source", json!({ "documentId": doc_id }));
    assert_eq!(status["state"], "changed");

    // "Use updated file" keeps the highlight and card.
    let confirmed = h.ok(
        "relink_document",
        json!({ "documentId": doc_id, "confirmInPlace": true }),
    );
    assert_eq!(confirmed["contentChanged"], true);
    assert!(confirmed.get("removedDocumentId").is_none());
    let graph = h.ok(
        "load_notebook_graph",
        json!({ "notebookId": notebook["id"] }),
    );
    assert_eq!(graph["annotations"][0]["id"], excerpt["annotation"]["id"]);
    assert_eq!(graph["cards"][0]["id"], excerpt["card"]["id"]);

    // Pre-seeded legacy duplicate at the SAME path holding v3's hash:
    // create an empty doc for v3 bytes at a temp path, then move it onto `notes.md`
    // so both `doc_id` (v2 + excerpt/card/bookmark) and `empty_dup` (v3, empty) share `notes.md`.
    let bookmark = h.ok(
        "create_bookmark",
        json!({
            "input": {
                "documentId": doc_id,
                "anchor": { "format": "txt", "startByteOffset": 0, "endByteOffset": 6, "lineIndex": 0 },
                "label": "Saved bookmark",
            }
        }),
    );
    let current_hash_before_dup = confirmed["document"]["fileHash"]
        .as_str()
        .unwrap()
        .to_owned();
    let staged_v3 = h.dir.path().join("staged-v3.md");
    std::fs::write(&staged_v3, "edited notes v3").unwrap();
    let empty_dup = register_and_grant(h.app.handle(), &staged_v3).unwrap();
    std::fs::rename(&staged_v3, &notes_path).unwrap();
    // Moving `staged_v3` onto `notes_path` associates `empty_dup` with `notes_path`
    // just like a pre-fix database that registered an empty duplicate for `notes.md`.
    let moved_dup = register_and_grant(h.app.handle(), &notes_path).unwrap();
    assert_eq!(moved_dup.id, empty_dup.id);
    assert_eq!(moved_dup.file_path, notes_path.to_string_lossy());

    // Now both rows sit at `notes_path`. Reopening via Open or drop MUST select the
    // annotated/bookmarked original (keeping its older hash) so the recovery screen shows!
    let legacy_pick = register_and_grant(h.app.handle(), &notes_path).unwrap();
    assert_eq!(legacy_pick.id, doc_id);
    assert_eq!(legacy_pick.file_hash, current_hash_before_dup);
    let legacy_drop = register_dropped_paths(h.app.handle(), std::slice::from_ref(&notes_path));
    assert!(legacy_drop.errors.is_empty());
    assert_eq!(legacy_drop.documents.len(), 1);
    assert_eq!(legacy_drop.documents[0].id, doc_id);
    assert_eq!(legacy_drop.documents[0].file_hash, current_hash_before_dup);
    assert_eq!(
        h.ok("verify_document_source", json!({ "documentId": doc_id }))["state"],
        "changed"
    );

    // Confirming in place removes the same-source empty duplicate and preserves bookmark, annotation, and card.
    let recovered = h.ok(
        "relink_document",
        json!({ "documentId": doc_id, "confirmInPlace": true }),
    );
    assert_eq!(recovered["document"]["id"], doc_id);
    assert_eq!(recovered["removedDocumentId"], empty_dup.id);
    let docs_after_empty = h.ok("list_documents", json!({}));
    assert_eq!(docs_after_empty.as_array().unwrap().len(), 1);
    let graph_after = h.ok(
        "load_notebook_graph",
        json!({ "notebookId": notebook["id"] }),
    );
    assert_eq!(
        graph_after["annotations"][0]["id"],
        excerpt["annotation"]["id"]
    );
    assert_eq!(graph_after["cards"][0]["id"], excerpt["card"]["id"]);
    assert_eq!(h.ok("list_bookmarks", json!({}))[0]["id"], bookmark["id"]);

    // Relinking an independent PDF `a.pdf` to another independent PDF `b.pdf` with a saved 90° layout
    // is rejected, preserving `b.pdf`'s ID, layout, and document entry.
    let pdf_a = h.register("a.pdf", "%PDF-1.4\na");
    let pdf_b = h.register("b.pdf", "%PDF-1.4\nb");
    let pdf_a_id = pdf_a["id"].as_str().unwrap();
    let pdf_b_id = pdf_b["id"].as_str().unwrap();
    h.ok(
        "save_pdf_layout",
        json!({
            "documentId": pdf_b_id,
            "layout": {
                "displayMode": "continuous",
                "zoomMode": "fit-width",
                "scale": 1.0,
                "rotation": 90,
                "coverPageAlone": false
            }
        }),
    );
    let pdf_b_path = h.dir.path().join("b.pdf");
    let pdf_err = relink_and_grant(h.app.handle(), pdf_a_id, &pdf_b_path).unwrap_err();
    let pdf_err_wire = serde_json::to_value(pdf_err).unwrap();
    assert_eq!(pdf_err_wire["code"], "invalid_graph");
    assert!(
        pdf_err_wire["message"].as_str().unwrap().contains("\"b\""),
        "error should name the entry holding the file: {pdf_err_wire}"
    );
    let b_layout = h.ok("get_pdf_layout", json!({ "documentId": pdf_b_id }));
    assert_eq!(b_layout["rotation"], 90);
    assert_eq!(
        h.ok("list_documents", json!({})).as_array().unwrap().len(),
        3
    );

    // Same-source PDF duplicate with a differing layout pauses with `layoutConflict` over IPC
    // until the reader chooses `keep-original` or `keep-duplicate`.
    let pdf_a_path = h.dir.path().join("a.pdf");
    let pdf_a_bm = h.ok(
        "create_bookmark",
        json!({
            "input": {
                "documentId": pdf_a_id,
                "anchor": {
                    "format": "pdf",
                    "pageIndex": 0,
                    "rects": [{ "x": 0.1, "y": 0.1, "width": 0.2, "height": 0.05 }]
                },
                "label": "PDF Page 1",
            }
        }),
    );
    h.ok(
        "save_pdf_layout",
        json!({
            "documentId": pdf_a_id,
            "layout": {
                "displayMode": "continuous",
                "zoomMode": "fit-width",
                "scale": 1.0,
                "rotation": 0,
                "coverPageAlone": false
            }
        }),
    );
    let staged_pdf_v2 = h.dir.path().join("staged-a-v2.pdf");
    std::fs::write(&staged_pdf_v2, b"%PDF-1.4\na-v2").unwrap();
    let pdf_dup = register_and_grant(h.app.handle(), &staged_pdf_v2).unwrap();
    std::fs::rename(&staged_pdf_v2, &pdf_a_path).unwrap();
    let moved_pdf_dup = register_and_grant(h.app.handle(), &pdf_a_path).unwrap();
    assert_eq!(moved_pdf_dup.id, pdf_dup.id);
    h.ok(
        "save_pdf_layout",
        json!({
            "documentId": pdf_dup.id,
            "layout": {
                "displayMode": "two-page",
                "zoomMode": "fit-width",
                "scale": 1.0,
                "rotation": 0,
                "coverPageAlone": false
            }
        }),
    );

    // 1) Without `duplicateLayoutResolution`, IPC pauses and returns `layoutConflict` without writing.
    let paused_ipc = h.ok(
        "relink_document",
        json!({ "documentId": pdf_a_id, "confirmInPlace": true }),
    );
    assert_eq!(paused_ipc["contentChanged"], false);
    assert_eq!(
        paused_ipc["layoutConflict"]["duplicateDocumentId"],
        pdf_dup.id
    );
    assert!(
        paused_ipc["layoutConflict"]["originalFileHash"]
            .as_str()
            .is_some_and(|s| !s.is_empty())
    );
    assert!(
        paused_ipc["layoutConflict"]["targetFileHash"]
            .as_str()
            .is_some_and(|s| !s.is_empty())
    );
    assert_eq!(
        paused_ipc["layoutConflict"]["originalLayout"]["displayMode"],
        "continuous"
    );
    assert_eq!(
        paused_ipc["layoutConflict"]["duplicateLayout"]["displayMode"],
        "two-page"
    );
    assert_eq!(
        h.ok("list_documents", json!({})).as_array().unwrap().len(),
        4
    );

    // 2) Mutating `pdf_dup`'s layout while the dialog is open causes a stale snapshot
    //    confirmation over IPC to write nothing and return the refreshed `layoutConflict`.
    h.ok(
        "save_pdf_layout",
        json!({
            "documentId": pdf_dup.id,
            "layout": {
                "displayMode": "two-page",
                "zoomMode": "fit-width",
                "scale": 1.0,
                "rotation": 90,
                "coverPageAlone": false
            }
        }),
    );
    let stale_ipc = h.ok(
        "relink_document",
        json!({
            "documentId": pdf_a_id,
            "confirmInPlace": true,
            "duplicateLayoutResolution": {
                "choice": "keep-duplicate",
                "originalFileHash": paused_ipc["layoutConflict"]["originalFileHash"],
                "targetFileHash": paused_ipc["layoutConflict"]["targetFileHash"],
                "duplicateDocumentId": paused_ipc["layoutConflict"]["duplicateDocumentId"],
                "originalLayout": paused_ipc["layoutConflict"]["originalLayout"],
                "duplicateLayout": paused_ipc["layoutConflict"]["duplicateLayout"]
            }
        }),
    );
    assert_eq!(stale_ipc["contentChanged"], false);
    assert_eq!(
        stale_ipc["layoutConflict"]["duplicateDocumentId"],
        pdf_dup.id
    );
    assert_eq!(
        stale_ipc["layoutConflict"]["duplicateLayout"]["rotation"],
        90
    );
    assert_eq!(
        h.ok("list_documents", json!({})).as_array().unwrap().len(),
        4
    );

    // 3) Confirming with the fresh `duplicateLayoutResolution` commits atomically, removes
    //    `pdf_dup`, applies `two-page` + `90°` to `pdf_a_id`, and preserves `pdf_a_bm`.
    let resolved_ipc = h.ok(
        "relink_document",
        json!({
            "documentId": pdf_a_id,
            "confirmInPlace": true,
            "duplicateLayoutResolution": {
                "choice": "keep-duplicate",
                "originalFileHash": stale_ipc["layoutConflict"]["originalFileHash"],
                "targetFileHash": stale_ipc["layoutConflict"]["targetFileHash"],
                "duplicateDocumentId": stale_ipc["layoutConflict"]["duplicateDocumentId"],
                "originalLayout": stale_ipc["layoutConflict"]["originalLayout"],
                "duplicateLayout": stale_ipc["layoutConflict"]["duplicateLayout"]
            }
        }),
    );
    assert_eq!(resolved_ipc["contentChanged"], true);
    assert_eq!(resolved_ipc["document"]["id"], pdf_a_id);
    assert_eq!(resolved_ipc["removedDocumentId"], pdf_dup.id);
    assert!(resolved_ipc.get("layoutConflict").is_none());
    assert_eq!(resolved_ipc["resolvedPdfLayout"]["displayMode"], "two-page");
    assert_eq!(resolved_ipc["resolvedPdfLayout"]["rotation"], 90);
    assert_eq!(
        h.ok("get_pdf_layout", json!({ "documentId": pdf_a_id }))["displayMode"],
        "two-page"
    );
    assert_eq!(
        h.ok("get_pdf_layout", json!({ "documentId": pdf_a_id }))["rotation"],
        90
    );
    assert_eq!(
        h.ok("list_documents", json!({})).as_array().unwrap().len(),
        3
    );
    assert!(
        h.ok("list_bookmarks", json!({}))
            .as_array()
            .unwrap()
            .iter()
            .any(|b| b["id"] == pdf_a_bm["id"])
    );

    // 4) If the file on disk is atomically replaced or overwritten in place between
    //    off-lock hashing and DB commit, `confirm_relink_in_place_and_grant_with_hasher`
    //    discards the confirmation with zero writes so the original hash, duplicate row,
    //    and both saved layouts remain untouched (#214).
    let staged_pdf_v3 = h.dir.path().join("staged-a-v3.pdf");
    let bytes_v3 = b"%PDF-1.4\na-v3-same";
    let bytes_v4 = b"%PDF-1.4\na-v4-same";
    assert_eq!(bytes_v3.len(), bytes_v4.len());
    std::fs::write(&staged_pdf_v3, bytes_v3).unwrap();
    let pdf_dup_v3 = register_and_grant(h.app.handle(), &staged_pdf_v3).unwrap();
    std::fs::rename(&staged_pdf_v3, &pdf_a_path).unwrap();
    let moved_dup_v3 = register_and_grant(h.app.handle(), &pdf_a_path).unwrap();
    assert_eq!(moved_dup_v3.id, pdf_dup_v3.id);
    h.ok(
        "save_pdf_layout",
        json!({
            "documentId": pdf_dup_v3.id,
            "layout": {
                "displayMode": "single",
                "zoomMode": "fit-width",
                "scale": 1.0,
                "rotation": 270,
                "coverPageAlone": false
            }
        }),
    );
    let hash_before_race = resolved_ipc["document"]["fileHash"]
        .as_str()
        .unwrap()
        .to_owned();
    let paused_v3 = h.ok(
        "relink_document",
        json!({ "documentId": pdf_a_id, "confirmInPlace": true }),
    );
    let conflict_v3 = &paused_v3["layoutConflict"];
    let resolution_v3: synapse_core::domain::DuplicatePdfLayoutResolution =
        serde_json::from_value(json!({
            "choice": "keep-duplicate",
            "originalFileHash": conflict_v3["originalFileHash"],
            "targetFileHash": conflict_v3["targetFileHash"],
            "duplicateDocumentId": conflict_v3["duplicateDocumentId"],
            "originalLayout": conflict_v3["originalLayout"],
            "duplicateLayout": conflict_v3["duplicateLayout"],
        }))
        .unwrap();

    // (a) Atomic replacement right after hashing `bytes_v3`.
    let tmp_replace = h.dir.path().join("atomic-v4.pdf");
    let atomic_err = crate::access::confirm_relink_in_place_and_grant_with_hasher(
        h.app.handle(),
        pdf_a_id,
        Some(&resolution_v3),
        |p| {
            let hashed = synapse_core::fs_reader::hash_file_with_fingerprint(p)?;
            std::fs::write(&tmp_replace, bytes_v4).unwrap();
            std::fs::rename(&tmp_replace, p).unwrap();
            Ok(hashed)
        },
    )
    .unwrap_err();
    assert_eq!(
        serde_json::to_value(atomic_err).unwrap()["code"],
        "invalid_graph"
    );
    assert_eq!(
        h.ok("list_documents", json!({}))
            .as_array()
            .unwrap()
            .iter()
            .find(|d| d["id"] == pdf_a_id)
            .unwrap()["fileHash"],
        hash_before_race
    );
    assert_eq!(
        h.ok("get_pdf_layout", json!({ "documentId": pdf_a_id }))["rotation"],
        90
    );
    assert_eq!(
        h.ok("get_pdf_layout", json!({ "documentId": pdf_dup_v3.id }))["rotation"],
        270
    );
    assert_eq!(
        h.ok("verify_document_source", json!({ "documentId": pdf_a_id }))["state"],
        "changed"
    );

    // (b) Same-length in-place overwrite right after hashing `bytes_v3`.
    std::fs::write(&pdf_a_path, bytes_v3).unwrap();
    let inplace_err = crate::access::confirm_relink_in_place_and_grant_with_hasher(
        h.app.handle(),
        pdf_a_id,
        Some(&resolution_v3),
        |p| {
            let hashed = synapse_core::fs_reader::hash_file_with_fingerprint(p)?;
            std::fs::write(p, bytes_v4).unwrap();
            Ok(hashed)
        },
    )
    .unwrap_err();
    assert_eq!(
        serde_json::to_value(inplace_err).unwrap()["code"],
        "invalid_graph"
    );
    assert_eq!(
        h.ok("list_documents", json!({}))
            .as_array()
            .unwrap()
            .iter()
            .find(|d| d["id"] == pdf_a_id)
            .unwrap()["fileHash"],
        hash_before_race
    );
    assert_eq!(
        h.ok("get_pdf_layout", json!({ "documentId": pdf_a_id }))["rotation"],
        90
    );
    assert_eq!(
        h.ok("get_pdf_layout", json!({ "documentId": pdf_dup_v3.id }))["rotation"],
        270
    );
    assert_eq!(
        h.ok("verify_document_source", json!({ "documentId": pdf_a_id }))["state"],
        "changed"
    );

    // Relink colliding with another independent document that holds records is rejected and names it.
    let protected_path = h.dir.path().join("protected-copy.md");
    std::fs::write(&protected_path, "edited notes v4").unwrap();
    let protected_doc = register_and_grant(h.app.handle(), &protected_path).unwrap();
    h.ok(
        "create_annotation",
        json!({
            "input": {
                "documentId": protected_doc.id,
                "notebookId": notebook["id"],
                "anchor": { "format": "txt", "startByteOffset": 0, "endByteOffset": 6, "lineIndex": 0 },
                "excerptText": "edited",
                "excerptImagePng": null,
                "note": null,
                "color": "#fde047",
                "style": "highlight",
            }
        }),
    );
    std::fs::write(&notes_path, "edited notes v4").unwrap();

    let err = h
        .call(
            "relink_document",
            json!({ "documentId": doc_id, "confirmInPlace": true }),
        )
        .unwrap_err();
    assert_eq!(err["code"], "invalid_graph");
    assert!(
        err["message"].as_str().unwrap().contains("protected-copy"),
        "error should name the entry holding the file: {err}"
    );
    assert_eq!(
        h.ok("list_documents", json!({})).as_array().unwrap().len(),
        5
    );
}

/// Issue #227: opening, dropping, relinking, or relaunching a PDF or EPUB
/// through a relative symlink must pass `asset_protocol_scope().is_allowed`
/// without hitting Tauri's `read_link` HTTP 403 bug.
#[cfg(unix)]
#[test]
fn relative_symlink_pdf_and_epub_register_relink_and_startup_grant_asset_scope() {
    use std::os::unix::fs::symlink;
    use std::path::Path;

    let dir = tempfile::tempdir().unwrap();
    let archive = dir.path().join("archive");
    let readings = dir.path().join("readings");
    std::fs::create_dir_all(&archive).unwrap();
    std::fs::create_dir_all(&readings).unwrap();

    // 1. Same-directory relative symlink (`ln -s target.pdf link.pdf`) via `register_and_grant`.
    let target_pdf = readings.join("target.pdf");
    std::fs::write(&target_pdf, b"%PDF-1.4\nsame-dir").unwrap();
    let link_pdf = readings.join("link.pdf");
    symlink("target.pdf", &link_pdf).unwrap();

    // 2. Parent-relative symlink (`ln -s ../archive/target.epub link.epub`) via drag-and-drop.
    let target_epub = archive.join("target.epub");
    std::fs::write(&target_epub, b"PK\x03\x04epub-bytes").unwrap();
    let link_epub = readings.join("link.epub");
    symlink("../archive/target.epub", &link_epub).unwrap();

    // 3. Replacement relative symlink for `relink_and_grant`.
    let replacement_pdf = archive.join("replacement.pdf");
    std::fs::write(&replacement_pdf, b"%PDF-1.4\nreplacement").unwrap();
    let relink_pdf = readings.join("relinked.pdf");
    symlink("../archive/replacement.pdf", &relink_pdf).unwrap();

    let h = Harness::in_dir(dir);

    let pdf_doc = register_and_grant(h.app.handle(), &link_pdf).unwrap();
    assert_eq!(pdf_doc.title, "link");
    assert!(!Path::new(&pdf_doc.file_path).is_symlink());
    assert!(
        h.app.asset_protocol_scope().is_allowed(&pdf_doc.file_path),
        "same-dir relative symlink PDF must be allowed by asset protocol scope"
    );

    let dropped = register_dropped_paths(h.app.handle(), std::slice::from_ref(&link_epub));
    assert!(dropped.errors.is_empty());
    assert_eq!(dropped.documents.len(), 1);
    let epub_doc = &dropped.documents[0];
    assert_eq!(epub_doc.title, "link");
    assert!(!Path::new(&epub_doc.file_path).is_symlink());
    assert!(
        h.app.asset_protocol_scope().is_allowed(&epub_doc.file_path),
        "parent-relative symlink EPUB must be allowed by asset protocol scope"
    );

    let relinked = relink_and_grant(h.app.handle(), &pdf_doc.id, &relink_pdf).unwrap();
    assert_eq!(relinked.document.title, "relinked");
    assert!(!Path::new(&relinked.document.file_path).is_symlink());
    assert!(
        h.app
            .asset_protocol_scope()
            .is_allowed(&relinked.document.file_path),
        "relinked relative symlink PDF must be allowed by asset protocol scope"
    );

    // 4. Subsequent app launch (`grant_all`): both newly registered canonical rows
    // and pre-existing relative-symlink rows (for example a file replaced by a
    // relative symlink between sessions) become allowed without HTTP 403.
    let legacy_pdf = archive.join("legacy.pdf");
    std::fs::write(&legacy_pdf, b"%PDF-1.4\nlegacy").unwrap();
    let legacy_link = readings.join("legacy-link.pdf");
    std::fs::write(&legacy_link, b"%PDF-1.4\nlegacy").unwrap();
    let legacy_doc = register_and_grant(h.app.handle(), &legacy_link).unwrap();
    assert_eq!(legacy_doc.file_path, legacy_link.to_string_lossy());
    std::fs::remove_file(&legacy_link).unwrap();
    symlink("../archive/legacy.pdf", &legacy_link).unwrap();

    let relaunched = Harness::in_dir(h.dir);
    let state = relaunched.app.state::<AppState>();
    grant_all(&relaunched.app, &state).unwrap();
    let listed = relaunched.ok("list_documents", json!({}));
    let docs = listed.as_array().unwrap();
    assert_eq!(docs.len(), 3);
    for doc in docs {
        let path = doc["filePath"].as_str().unwrap();
        assert!(
            !Path::new(path).is_symlink(),
            "startup grant_all should leave no raw symlink paths: {path}"
        );
        assert!(
            relaunched.app.asset_protocol_scope().is_allowed(path),
            "reopened document must be allowed on subsequent launch: {path}"
        );
    }

    // 5. Confirm-in-place IPC (`confirmInPlace: true`) on PDF and EPUB symlinks pointing to
    //    both extensionless and differently-extended targets (e.g. `paper.pdf -> data.bin`)
    //    must succeed while preserving document id, format, and title, whereas picker relink
    //    still rejects unsupported extensions (#227).
    let cases = [
        (
            "paper-noext.pdf",
            "pdf_blob_noext",
            "pdf",
            b"%PDF-1.4\nv1".as_slice(),
            b"%PDF-1.4\nv2".as_slice(),
        ),
        (
            "paper-bin.pdf",
            "data.bin",
            "pdf",
            b"%PDF-1.4\nbin1".as_slice(),
            b"%PDF-1.4\nbin2".as_slice(),
        ),
        (
            "book-noext.epub",
            "epub_blob_noext",
            "epub",
            b"PK\x03\x04e1".as_slice(),
            b"PK\x03\x04e2".as_slice(),
        ),
        (
            "book-dat.epub",
            "payload.dat",
            "epub",
            b"PK\x03\x04d1".as_slice(),
            b"PK\x03\x04d2".as_slice(),
        ),
    ];
    let archive_after = relaunched.dir.path().join("archive");
    let readings_after = relaunched.dir.path().join("readings");
    for (link_name, target_name, expected_format, bytes_v1, bytes_v2) in cases {
        let target_path = archive_after.join(target_name);
        std::fs::write(&target_path, bytes_v1).unwrap();
        let link_path = readings_after.join(link_name);
        symlink(format!("../archive/{target_name}"), &link_path).unwrap();

        let registered = register_and_grant(relaunched.app.handle(), &link_path).unwrap();
        let expected_title = link_name.split('.').next().unwrap();
        assert_eq!(registered.title, expected_title);
        assert_eq!(registered.format.as_str(), expected_format);
        assert!(
            relaunched
                .app
                .asset_protocol_scope()
                .is_allowed(&registered.file_path),
            "symlink target {target_name} must be allowed in asset scope"
        );

        std::fs::write(&target_path, bytes_v2).unwrap();
        let changed = relaunched.ok(
            "verify_document_source",
            json!({ "documentId": registered.id }),
        );
        assert_eq!(changed["state"], "changed");

        let confirmed = relaunched.ok(
            "relink_document",
            json!({ "documentId": registered.id, "confirmInPlace": true }),
        );
        assert_eq!(confirmed["contentChanged"], true);
        assert_eq!(confirmed["document"]["id"], registered.id);
        assert_eq!(confirmed["document"]["format"], expected_format);
        assert_eq!(confirmed["document"]["title"], expected_title);
        assert!(
            relaunched
                .app
                .asset_protocol_scope()
                .is_allowed(confirmed["document"]["filePath"].as_str().unwrap()),
            "confirmed symlink target {target_name} must remain allowed in asset scope"
        );

        // Picker relink to a file with unsupported extension is still rejected.
        let picker_err =
            relink_and_grant(relaunched.app.handle(), &registered.id, &target_path).unwrap_err();
        assert_eq!(
            serde_json::to_value(picker_err).unwrap()["code"],
            "unsupported_format"
        );
    }
}

/// Every extension in `fixtures/contract/document-formats.json` must be
/// declared in `tauri.conf.json`'s `bundle.fileAssociations` with the Viewer
/// role and Alternate rank so macOS Finder Open With and Dock drops accept
/// exactly the formats the app opens without hijacking existing defaults (#215).
#[test]
fn file_associations_match_document_format_contract() {
    use std::collections::HashSet;

    let config: Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../fixtures/contract/document-formats.json"
    ))
    .unwrap();

    let expected_extensions: Vec<String> = contract["formats"]
        .as_array()
        .expect("document-formats.json must have a formats array")
        .iter()
        .flat_map(|entry| {
            entry["extensions"]
                .as_array()
                .expect("each format entry must list extensions")
                .iter()
                .map(|ext| ext.as_str().expect("extension must be a string").to_owned())
        })
        .collect();

    let associations = config["bundle"]["fileAssociations"]
        .as_array()
        .expect("tauri.conf.json must declare bundle.fileAssociations");
    assert!(
        !associations.is_empty(),
        "bundle.fileAssociations must not be empty"
    );

    let mut declared_extensions = Vec::new();
    let mut seen = HashSet::new();
    for assoc in associations {
        assert_eq!(
            assoc["role"], "Viewer",
            "file association {assoc} must declare role Viewer"
        );
        assert_eq!(
            assoc["rank"], "Alternate",
            "file association {assoc} must declare rank Alternate"
        );
        assert!(
            assoc.get("exportedType").is_none(),
            "file association {assoc} must not export standard document types"
        );
        let exts = assoc["ext"]
            .as_array()
            .expect("each file association must list ext");
        assert!(!exts.is_empty(), "file association {assoc} has empty ext");
        for ext in exts {
            let ext = ext.as_str().expect("ext entry must be a string");
            assert!(
                !ext.starts_with('.'),
                "extension {ext} should omit leading dot"
            );
            assert!(
                seen.insert(ext.to_owned()),
                "duplicate file association extension: {ext}"
            );
            declared_extensions.push(ext.to_owned());
        }
    }

    assert_eq!(
        declared_extensions, expected_extensions,
        "bundle.fileAssociations extensions must stay equal to document-formats.json"
    );
}

#[test]
fn os_open_files_buffer_during_cold_launch_then_register_grant_and_emit_on_flush() {
    use std::sync::mpsc;
    use std::time::Duration;
    use tauri::{Listener, Url};

    let h = Harness::new();
    let pdf = h.dir.path().join("Paper One.pdf");
    let md = h.dir.path().join("Lecture Notes.md");
    let docx = h.dir.path().join("Unsupported.docx");
    let folder = h.dir.path().join("Readings Folder");
    std::fs::write(&pdf, b"%PDF-1.4 sample").unwrap();
    std::fs::write(&md, "# Lecture notes\n").unwrap();
    std::fs::write(&docx, b"not supported").unwrap();
    std::fs::create_dir(&folder).unwrap();

    // Cold launch: OS delivers URLs before the frontend registers its listener.
    let cold_urls = vec![
        Url::from_file_path(&pdf).unwrap(),
        Url::parse("https://example.com/ignored.pdf").unwrap(),
        Url::from_file_path(&docx).unwrap(),
        Url::from_file_path(&folder).unwrap(),
        Url::from_file_path(&md).unwrap(),
    ];
    handle_os_open_paths(h.app.handle(), urls_to_paths(&cold_urls));

    // Nothing has been registered or granted yet while waiting for the webview.
    assert!(
        h.ok("list_documents", json!({}))
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert!(!h.asset_allowed(&pdf));
    assert!(!h.asset_allowed(&md));

    let (tx, rx) = mpsc::channel::<Value>();
    let _unlisten = h.app.listen(DOCUMENTS_DROPPED_EVENT, move |event| {
        let payload: Value = serde_json::from_str(event.payload()).unwrap();
        let _ = tx.send(payload);
    });

    // Frontend subscribes and flushes pending open files (no paths cross IPC).
    h.ok("flush_pending_open_files", json!({}));

    let cold_payload = rx
        .recv_timeout(Duration::from_secs(5))
        .expect("cold-launch documents-dropped event must arrive after flush");

    let documents = cold_payload["documents"].as_array().unwrap();
    assert_eq!(documents.len(), 2);
    assert_eq!(documents[0]["title"], "Paper One");
    assert_eq!(documents[0]["format"], "pdf");
    assert_eq!(documents[1]["title"], "Lecture Notes");
    assert_eq!(documents[1]["format"], "txt");

    let errors = cold_payload["errors"].as_array().unwrap();
    assert_eq!(errors.len(), 2);
    assert_eq!(errors[0]["fileName"], "Unsupported.docx");
    assert_eq!(errors[0]["code"], "unsupported_format");
    assert_eq!(errors[1]["fileName"], "Readings Folder");
    assert_eq!(errors[1]["code"], "is_directory");

    let cold_seq = cold_payload["batchSeq"].as_u64().unwrap();
    assert!(cold_seq > 0);
    assert!(h.asset_allowed(&pdf));
    assert!(h.asset_allowed(&md));
    assert!(!h.asset_allowed(&docx));
    assert!(!h.asset_allowed(&folder));

    // Repeated flush is a no-op and emits nothing.
    h.ok("flush_pending_open_files", json!({}));
    assert!(rx.recv_timeout(Duration::from_millis(100)).is_err());

    // Warm open: once ready, new Finder / Dock events dispatch immediately.
    let epub = h.dir.path().join("Course Book.epub");
    std::fs::write(&epub, b"PK\x03\x04epub").unwrap();
    let warm_urls = vec![Url::from_file_path(&epub).unwrap()];
    handle_os_open_paths(h.app.handle(), urls_to_paths(&warm_urls));

    let warm_payload = rx
        .recv_timeout(Duration::from_secs(5))
        .expect("warm OS open must emit documents-dropped immediately");
    let warm_docs = warm_payload["documents"].as_array().unwrap();
    assert_eq!(warm_docs.len(), 1);
    assert_eq!(warm_docs[0]["title"], "Course Book");
    assert_eq!(warm_docs[0]["format"], "epub");
    assert!(warm_payload["errors"].as_array().unwrap().is_empty());
    assert!(warm_payload["batchSeq"].as_u64().unwrap() > cold_seq);
    assert!(h.asset_allowed(&epub));
    assert_eq!(
        h.ok("list_documents", json!({})).as_array().unwrap().len(),
        3
    );

    // Remote origins must never be able to invoke the flush command.
    assert!(
        h.call_from("https://example.com", "flush_pending_open_files", json!({}))
            .is_err()
    );
}

/// macOS delivers cold-launch `RunEvent::Opened` before `Builder::setup` has
/// opened `AppState` or created the main window (#215). Verify queuing works
/// when only `PendingOpenFiles` is managed, then succeeds once setup finishes.
#[test]
fn os_open_files_before_setup_buffer_without_app_state_or_window() {
    use std::sync::mpsc;
    use std::time::Duration;
    use tauri::{Listener, Url};

    let dir = tempfile::tempdir().unwrap();
    let epub = dir.path().join("Cold Start.epub");
    std::fs::write(&epub, b"PK\x03\x04cold").unwrap();

    let app = crate::with_commands(mock_builder())
        .manage(PendingOpenFiles::default())
        .build(mock_context(noop_assets()))
        .unwrap();

    // Arrives before `AppState` or the main window exist.
    handle_os_open_paths(
        app.handle(),
        urls_to_paths(&[Url::from_file_path(&epub).unwrap()]),
    );

    // Setup later opens the DB and builds the main window.
    let state = AppState::open(&dir.path().join("test.sqlite3")).unwrap();
    app.manage(state);
    app.manage(CloseFlushCoordinator::default());
    let window = WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();

    let (tx, rx) = mpsc::channel::<Value>();
    let _unlisten = app.listen(DOCUMENTS_DROPPED_EVENT, move |event| {
        let payload: Value = serde_json::from_str(event.payload()).unwrap();
        let _ = tx.send(payload);
    });

    get_ipc_response(
        &window,
        InvokeRequest {
            cmd: "flush_pending_open_files".into(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: LOCAL_ORIGIN.parse().unwrap(),
            body: InvokeBody::Json(json!({})),
            headers: Default::default(),
            invoke_key: INVOKE_KEY.to_string(),
        },
    )
    .unwrap();

    let payload = rx
        .recv_timeout(Duration::from_secs(5))
        .expect("pre-setup cold-launch file must emit after flush");
    let docs = payload["documents"].as_array().unwrap();
    assert_eq!(docs.len(), 1);
    assert_eq!(docs[0]["title"], "Cold Start");
    assert_eq!(docs[0]["format"], "epub");
    assert!(app.asset_protocol_scope().is_allowed(&epub));
}

#[test]
fn os_open_batches_preserve_arrival_sequences_when_older_hash_finishes_last() {
    use std::sync::{Arc, Mutex, mpsc};
    use std::time::Duration;
    use synapse_core::db::hash_document_for_registration;
    use tauri::{Listener, Url};

    let h = Harness::new();
    let older = h.dir.path().join("Older.txt");
    let newer = h.dir.path().join("Newer.txt");
    std::fs::write(&older, "older large content").unwrap();
    std::fs::write(&newer, "newer tiny content").unwrap();

    // Two distinct cold-launch OS open events arrive before readiness.
    handle_os_open_paths(
        h.app.handle(),
        urls_to_paths(&[Url::from_file_path(&older).unwrap()]),
    );
    handle_os_open_paths(
        h.app.handle(),
        urls_to_paths(&[Url::from_file_path(&newer).unwrap()]),
    );

    let batches = h.app.state::<PendingOpenFiles>().mark_ready_and_take();
    assert_eq!(batches.len(), 2);
    assert_eq!(batches[0].paths, vec![older.clone()]);
    assert_eq!(batches[1].paths, vec![newer.clone()]);
    assert!(
        batches[1].batch_seq > batches[0].batch_seq,
        "newer batch must receive a strictly larger arrival-time batchSeq"
    );

    let (event_tx, event_rx) = mpsc::channel::<Value>();
    let _unlisten = h.app.listen(DOCUMENTS_DROPPED_EVENT, move |event| {
        let payload: Value = serde_json::from_str(event.payload()).unwrap();
        let _ = event_tx.send(payload);
    });

    // Block the older batch inside its file hasher until after the newer batch emits.
    let (older_started_tx, older_started_rx) = mpsc::channel::<()>();
    let (release_older_tx, release_older_rx) = mpsc::channel::<()>();
    let release_older_rx = Arc::new(Mutex::new(release_older_rx));

    let older_batch = batches[0].clone();
    let newer_batch = batches[1].clone();
    let release_for_older = Arc::clone(&release_older_rx);
    dispatch_batch_with_hasher(h.app.handle(), older_batch.clone(), move |path| {
        let _ = older_started_tx.send(());
        let _ = release_for_older
            .lock()
            .unwrap()
            .recv_timeout(Duration::from_secs(5));
        hash_document_for_registration(path)
    });
    older_started_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("older batch hasher should start");

    dispatch_batch_with_hasher(
        h.app.handle(),
        newer_batch.clone(),
        hash_document_for_registration,
    );

    let first_emitted = event_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("newer batch must emit first while older batch is still hashing");
    assert_eq!(first_emitted["batchSeq"], newer_batch.batch_seq);
    assert_eq!(first_emitted["documents"][0]["title"], "Newer");

    let _ = release_older_tx.send(());

    let second_emitted = event_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("older batch must emit second after release");
    assert_eq!(second_emitted["batchSeq"], older_batch.batch_seq);
    assert_eq!(second_emitted["documents"][0]["title"], "Older");
    assert!(
        first_emitted["batchSeq"].as_u64().unwrap() > second_emitted["batchSeq"].as_u64().unwrap()
    );
    assert!(h.asset_allowed(&older));
    assert!(h.asset_allowed(&newer));
}

#[cfg(unix)]
#[test]
fn startup_grant_all_skips_pending_recovery_symlink_and_recovers_original_book_225() {
    use std::os::unix::fs::symlink;
    use std::path::PathBuf;
    use synapse_core::domain::{DocumentFormat, ImportDocumentResult};
    use synapse_core::fs_reader::hash_file;

    const ENV_PHASE: &str = "SYNAPSE_TEST_TAURI_RECOVERY_PHASE";
    const ENV_DATA_DIR: &str = "SYNAPSE_TEST_TAURI_RECOVERY_DATA_DIR";
    const ENV_DOC_ID: &str = "SYNAPSE_TEST_TAURI_RECOVERY_DOC_ID";
    const ENV_MANAGED_PATH: &str = "SYNAPSE_TEST_TAURI_RECOVERY_MANAGED_PATH";
    const ENV_EXTERNAL_PATH: &str = "SYNAPSE_TEST_TAURI_RECOVERY_EXTERNAL_PATH";
    const ENV_SIBLING_PATH: &str = "SYNAPSE_TEST_TAURI_RECOVERY_SIBLING_PATH";

    let original_bytes = b"Original synced book content restored after symlink conflict\n";

    // Child subprocess entrypoint: runs an independent Tauri MockRuntime startup
    // (`AppState::open` -> `Database::open` sole-connection reconcile -> `grant_all`)
    // and verifies DB paths, asset protocol scope, and IPC read behavior.
    if let Ok(phase) = std::env::var(ENV_PHASE) {
        let data_dir = PathBuf::from(std::env::var(ENV_DATA_DIR).unwrap());
        let managed_doc_id = std::env::var(ENV_DOC_ID).unwrap();
        let managed_path = PathBuf::from(std::env::var(ENV_MANAGED_PATH).unwrap());
        let external_secret = PathBuf::from(std::env::var(ENV_EXTERNAL_PATH).unwrap());
        let canonical_external = std::fs::canonicalize(&external_secret).unwrap();
        let sibling_path = PathBuf::from(std::env::var(ENV_SIBLING_PATH).unwrap());

        let state = AppState::open(&data_dir.join("test.sqlite3")).unwrap();
        assert!(
            state.database().unwrap().is_sole_connection(),
            "phase {phase} must acquire sole-connection lock"
        );
        let app = crate::with_commands(mock_builder())
            .manage(state)
            .manage(CloseFlushCoordinator::default())
            .manage(PendingOpenFiles::default())
            .build(mock_context(noop_assets()))
            .unwrap();
        let window = WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();

        let state_ref = app.state::<AppState>();
        grant_all(app.handle(), &state_ref).unwrap();

        let invoke = |cmd: &str, args: Value| -> Result<Value, Value> {
            get_ipc_response(
                &window,
                InvokeRequest {
                    cmd: cmd.into(),
                    callback: CallbackFn(0),
                    error: CallbackFn(1),
                    url: LOCAL_ORIGIN.parse().unwrap(),
                    body: InvokeBody::Json(args),
                    headers: Default::default(),
                    invoke_key: INVOKE_KEY.to_string(),
                },
            )
            .map(|body| body.deserialize::<Value>().unwrap())
        };

        let listed = invoke("list_documents", json!({})).unwrap();
        let managed_row = listed
            .as_array()
            .unwrap()
            .iter()
            .find(|d| d["id"].as_str() == Some(managed_doc_id.as_str()))
            .expect("managed document row must exist");
        let scope = app.asset_protocol_scope();

        match phase.as_str() {
            "launch1" => {
                // 1a. DB row keeps original managed path (never rewritten to external target).
                assert_eq!(
                    managed_row["filePath"].as_str().unwrap(),
                    managed_path.to_string_lossy(),
                    "first launch must NOT rewrite pending-recovery managed path to symlink target"
                );
                // 1b. Neither external file nor conflicting managed slot is granted in asset scope.
                assert!(
                    !scope.is_allowed(&external_secret),
                    "unregistered external symlink target must NOT be granted in asset scope"
                );
                assert!(
                    !scope.is_allowed(&canonical_external),
                    "canonical external symlink target must NOT be granted in asset scope"
                );
                assert!(
                    !scope.is_allowed(&managed_path),
                    "pending-recovery managed path must NOT be granted while conflict exists"
                );
                assert!(
                    scope.is_allowed(&sibling_path),
                    "unrelated healthy documents must still be granted normally"
                );
                // 1c. IPC readers and verification refuse to follow the conflicting symlink.
                let verify = invoke(
                    "verify_document_source",
                    json!({ "documentId": managed_doc_id }),
                )
                .unwrap();
                assert_eq!(verify["state"], "missing");
                assert!(
                    invoke(
                        "read_text_stream",
                        json!({
                            "documentId": managed_doc_id,
                            "encoding": null,
                            "streamId": null,
                            "onChunk": "__CHANNEL__:1"
                        }),
                    )
                    .is_err(),
                    "read_text_stream must not read conflicting external symlink target"
                );
            }
            "launch2" => {
                // 2a. DB row still points at managed_path and is marked as managed copy.
                assert_eq!(
                    managed_row["filePath"].as_str().unwrap(),
                    managed_path.to_string_lossy()
                );
                assert_eq!(managed_row["isManagedCopy"], true);
                // 2b. Restored managed file is granted; external file stays denied.
                assert!(scope.is_allowed(&managed_path));
                assert!(!scope.is_allowed(&external_secret));
                assert!(!scope.is_allowed(&canonical_external));
                // 2c. Original book verifies healthy and opens/streams cleanly over IPC.
                let verify = invoke(
                    "verify_document_source",
                    json!({ "documentId": managed_doc_id }),
                )
                .unwrap();
                assert_eq!(verify["state"], "ok");
                let chunks = invoke(
                    "read_text_stream",
                    json!({
                        "documentId": managed_doc_id,
                        "encoding": null,
                        "streamId": null,
                        "onChunk": "__CHANNEL__:2"
                    }),
                )
                .unwrap();
                assert!(chunks.as_u64().unwrap() >= 1);
                assert_eq!(std::fs::read(&managed_path).unwrap(), original_bytes);
            }
            other => panic!("unexpected phase: {other}"),
        }
        return;
    }

    let data_dir = tempfile::tempdir().unwrap();
    let external_dir = tempfile::tempdir().unwrap();
    let external_secret = external_dir.path().join("unregistered-secret.txt");
    std::fs::write(
        &external_secret,
        b"EXTERNAL SECRET CONTENT - MUST NEVER BE GRANTED\n",
    )
    .unwrap();

    // Seed a managed-library book and a normal sibling book, then simulate an
    // uncommitted staged deletion (file moved to `sync-staging/` with its
    // `.intent.json` manifest, SQLite transaction never committed).
    let (managed_doc_id, managed_path, sibling_path, staging_dir) = {
        let mut db =
            synapse_core::db::Database::open(&data_dir.path().join("test.sqlite3")).unwrap();
        let sibling_path = data_dir.path().join("normal-sibling.txt");
        std::fs::write(&sibling_path, b"normal sibling document").unwrap();
        let _sibling = db.register_document(&sibling_path).unwrap();

        let seed_tmp = data_dir.path().join("seed-managed.txt");
        std::fs::write(&seed_tmp, original_bytes).unwrap();
        let file_hash = hash_file(&seed_tmp).unwrap();
        std::fs::remove_file(&seed_tmp).unwrap();

        let lib = db.managed_library().unwrap().clone();
        let managed_path = lib
            .target_path(DocumentFormat::Txt, &file_hash, "txt")
            .unwrap();
        std::fs::create_dir_all(managed_path.parent().unwrap()).unwrap();
        std::fs::write(&managed_path, original_bytes).unwrap();
        let ImportDocumentResult::Created(doc) = db
            .import_document(
                &managed_path,
                &file_hash,
                "Synced Novel",
                DocumentFormat::Txt,
            )
            .unwrap()
        else {
            panic!("expected Created");
        };

        // Stage deletion without committing SQLite and leak the guard to match
        // an abrupt process crash before `tx.commit()`.
        let lease = lib.try_acquire_publish_exclusive_lock().unwrap().unwrap();
        let staged = lib
            .stage_managed_file_for_deletion(&managed_path, &lease)
            .unwrap()
            .expect("staged deletion");
        std::mem::forget(staged);
        drop(lease);

        let staging_dir = lib.staging_dir();
        (doc.id, managed_path, sibling_path, staging_dir)
    };

    assert!(!managed_path.exists());
    // Occupy the managed-library path with a symlink to an unregistered external file.
    symlink(&external_secret, &managed_path).unwrap();

    let run_launch = |phase: &str| {
        let exe = std::env::current_exe().unwrap();
        let output = std::process::Command::new(exe)
            .arg("--exact")
            .arg("ipc_tests::startup_grant_all_skips_pending_recovery_symlink_and_recovers_original_book_225")
            .env(ENV_PHASE, phase)
            .env(ENV_DATA_DIR, data_dir.path())
            .env(ENV_DOC_ID, &managed_doc_id)
            .env(ENV_MANAGED_PATH, &managed_path)
            .env(ENV_EXTERNAL_PATH, &external_secret)
            .env(ENV_SIBLING_PATH, &sibling_path)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "phase {phase} failed:\nstdout:\n{}\nstderr:\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    };

    // Launch #1: symlink occupies managed path -> DB untouched, external file NOT granted,
    // symlink and staged recovery files remain intact.
    run_launch("launch1");
    assert!(
        std::fs::symlink_metadata(&managed_path)
            .unwrap()
            .file_type()
            .is_symlink()
    );
    assert_eq!(
        std::fs::read_dir(&staging_dir)
            .unwrap()
            .filter_map(Result::ok)
            .count(),
        2,
        "staged book and intent manifest must remain preserved during conflict"
    );

    // Clear conflict (remove symlink) -> Launch #2 restores original book, empties staging,
    // grants managed path, keeps external file denied, and opens original book cleanly.
    std::fs::remove_file(&managed_path).unwrap();
    run_launch("launch2");

    let restored_meta = std::fs::symlink_metadata(&managed_path).unwrap();
    assert!(!restored_meta.file_type().is_symlink() && restored_meta.is_file());
    assert_eq!(std::fs::read(&managed_path).unwrap(), original_bytes);
    assert_eq!(
        std::fs::read_dir(&staging_dir)
            .unwrap()
            .filter_map(Result::ok)
            .count(),
        0
    );
}

#[test]
fn verify_document_source_with_hasher_skips_unchanged_rehashes_and_reuses_windowed_txt_218() {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::mpsc;
    use std::time::{Duration, SystemTime};
    use synapse_core::domain::DocumentSourceState;
    use synapse_core::fs_reader::{SUPPORTS_SESSION_VERIFICATION_CACHE, hash_file};
    use synapse_core::text_window::TextWindowOpenVerification;

    let h = Harness::new();
    let doc = h.register(
        "large-notes.txt",
        "line one of corpus\nline two of corpus\n",
    );
    let doc_id = doc["id"].as_str().unwrap().to_owned();
    let path = h.dir.path().join("large-notes.txt");
    let old_mtime = SystemTime::now() - Duration::from_secs(10);
    std::fs::OpenOptions::new()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(old_mtime)
        .unwrap();

    // 1. Repeated serial verifications skip re-hashing when the platform supports
    //    unforgeable session caching (Unix) and fall back to full hashing otherwise (Windows).
    let hash_calls = AtomicUsize::new(0);
    for _ in 0..4 {
        let status = verify_document_source_with_hasher(h.app.handle(), &doc_id, |p| {
            hash_calls.fetch_add(1, Ordering::SeqCst);
            hash_file(p)
        })
        .unwrap();
        assert_eq!(status.state, DocumentSourceState::Ok);
    }
    let after_serial = if SUPPORTS_SESSION_VERIFICATION_CACHE {
        1
    } else {
        4
    };
    assert_eq!(hash_calls.load(Ordering::SeqCst), after_serial);

    // 2. Same-length in-place edit invalidates the cached fingerprint and triggers a re-hash.
    std::fs::write(&path, "line ONE of corpus\nline two of corpus\n").unwrap();
    let changed = verify_document_source_with_hasher(h.app.handle(), &doc_id, |p| {
        hash_calls.fetch_add(1, Ordering::SeqCst);
        hash_file(p)
    })
    .unwrap();
    assert_eq!(changed.state, DocumentSourceState::Changed);
    assert_eq!(hash_calls.load(Ordering::SeqCst), after_serial + 1);

    // 3. Confirming the edit in place clears the stale cache entry; once aged, the next verify
    //    hashes once and subsequent verifications skip hashing on cache-capable platforms.
    let relinked = h.ok(
        "relink_document",
        json!({ "documentId": doc_id, "confirmInPlace": true }),
    );
    assert_eq!(relinked["contentChanged"], true);
    std::fs::OpenOptions::new()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(SystemTime::now() - Duration::from_secs(10))
        .unwrap();

    let after_relink = verify_document_source_with_hasher(h.app.handle(), &doc_id, |p| {
        hash_calls.fetch_add(1, Ordering::SeqCst);
        hash_file(p)
    })
    .unwrap();
    assert_eq!(after_relink.state, DocumentSourceState::Ok);
    let after_relink_repeat = verify_document_source_with_hasher(h.app.handle(), &doc_id, |p| {
        hash_calls.fetch_add(1, Ordering::SeqCst);
        hash_file(p)
    })
    .unwrap();
    assert_eq!(after_relink_repeat.state, DocumentSourceState::Ok);
    let after_relink_expected = if SUPPORTS_SESSION_VERIFICATION_CACHE {
        after_serial + 2
    } else {
        after_serial + 3
    };
    assert_eq!(hash_calls.load(Ordering::SeqCst), after_relink_expected);

    // 4. Deleting/moving the file returns Missing without calling the hasher.
    let moved_path = h.dir.path().join("moved-large-notes.txt");
    std::fs::rename(&path, &moved_path).unwrap();
    let missing = verify_document_source_with_hasher(h.app.handle(), &doc_id, |p| {
        hash_calls.fetch_add(1, Ordering::SeqCst);
        hash_file(p)
    })
    .unwrap();
    assert_eq!(missing.state, DocumentSourceState::Missing);
    assert_eq!(hash_calls.load(Ordering::SeqCst), after_relink_expected);

    // 5. Windowed TXT open populates `AppState.source_verifications` so subsequent
    //    independent verification makes zero extra hasher calls on cache-capable platforms.
    std::fs::rename(&moved_path, &path).unwrap();
    let state = h.app.state::<AppState>();
    let doc_record = state.database().unwrap().get_document(&doc_id).unwrap();
    let never = AtomicBool::new(false);
    let info = state
        .text_windows
        .open_session_verified(
            &path,
            None,
            TextWindowOpenVerification {
                document_id: &doc_id,
                expected_file_hash: &doc_record.file_hash,
                cache: &state.source_verifications,
            },
            &state.decoders,
            10,
            &never,
        )
        .unwrap()
        .expect("windowed session should open");
    assert!(state.text_windows.close_session(&info.session_id));

    let after_window_open = verify_document_source_with_hasher(h.app.handle(), &doc_id, |p| {
        hash_calls.fetch_add(1, Ordering::SeqCst);
        hash_file(p)
    })
    .unwrap();
    assert_eq!(after_window_open.state, DocumentSourceState::Ok);
    let after_window_expected = if SUPPORTS_SESSION_VERIFICATION_CACHE {
        after_relink_expected
    } else {
        after_relink_expected + 1
    };
    assert_eq!(hash_calls.load(Ordering::SeqCst), after_window_expected);

    // 6. Concurrent overlapping verifications on ALL platforms (including Windows) share
    //    one in-flight hash pass.
    let concurrent_doc = h.register("concurrent-ipc.txt", "concurrent ipc check");
    let concurrent_id = concurrent_doc["id"].as_str().unwrap().to_owned();
    let concurrent_calls = Arc::new(AtomicUsize::new(0));
    let (entered_tx, entered_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let timeout = Duration::from_secs(5);

    let app1 = h.app.handle().clone();
    let id1 = concurrent_id.clone();
    let calls1 = Arc::clone(&concurrent_calls);
    let t1 = std::thread::spawn(move || {
        verify_document_source_with_hasher(&app1, &id1, |p| {
            calls1.fetch_add(1, Ordering::SeqCst);
            entered_tx.send(()).unwrap();
            release_rx.recv_timeout(timeout).unwrap();
            hash_file(p)
        })
    });
    entered_rx.recv_timeout(timeout).unwrap();

    let app2 = h.app.handle().clone();
    let id2 = concurrent_id.clone();
    let calls2 = Arc::clone(&concurrent_calls);
    let t2 = std::thread::spawn(move || {
        verify_document_source_with_hasher(&app2, &id2, |p| {
            calls2.fetch_add(1, Ordering::SeqCst);
            hash_file(p)
        })
    });

    std::thread::sleep(Duration::from_millis(25));
    release_tx.send(()).unwrap();

    assert_eq!(t1.join().unwrap().unwrap().state, DocumentSourceState::Ok);
    assert_eq!(t2.join().unwrap().unwrap().state, DocumentSourceState::Ok);
    assert_eq!(
        concurrent_calls.load(Ordering::SeqCst),
        1,
        "concurrent IPC verifications must share one in-flight hash across all platforms"
    );
}

/// Issue #234: opening a different file at a previously used path over IPC
/// supports both "Open as a new document" (detaching the old document, granting
/// asset scope to the new document, preserving old records for relink) and
/// "Use updated file" (#214).
#[test]
fn same_path_different_file_open_as_new_and_use_updated_over_ipc_234() {
    let h = Harness::new();
    let doc_a = h.register("paper.pdf", "%PDF-1.4\nPaper A content");
    let doc_a_id = doc_a["id"].as_str().unwrap().to_owned();
    let doc_a_hash = doc_a["fileHash"].as_str().unwrap().to_owned();
    let nb = h.ok("create_notebook", json!({ "title": "Study" }));
    let nb_id = nb["id"].as_str().unwrap().to_owned();
    let excerpt_a = h.ok(
        "create_excerpt",
        json!({
            "input": {
                "documentId": doc_a_id,
                "notebookId": nb_id,
                "anchor": {
                    "format": "pdf",
                    "pageIndex": 0,
                    "rects": [{ "x": 0.1, "y": 0.1, "width": 0.2, "height": 0.05 }]
                },
                "excerptText": "Paper A highlight",
                "excerptImagePng": null,
                "color": "#fde047",
                "parentNodeId": null,
                "posX": 0,
                "posY": 0
            }
        }),
    );
    let bookmark_a = h.ok(
        "create_bookmark",
        json!({
            "input": {
                "documentId": doc_a_id,
                "anchor": {
                    "format": "pdf",
                    "pageIndex": 0,
                    "rects": [{ "x": 0.1, "y": 0.1, "width": 0.2, "height": 0.05 }]
                },
                "label": "Page 1"
            }
        }),
    );

    // Replace `paper.pdf` with unrelated Paper B and keep a copy of Paper A elsewhere.
    let paper_path = h.dir.path().join("paper.pdf");
    let archive_a_path = h.dir.path().join("paper-a-saved.pdf");
    std::fs::write(&archive_a_path, "%PDF-1.4\nPaper A content").unwrap();
    std::fs::write(&paper_path, "%PDF-1.4\nPaper B unrelated content").unwrap();

    // Dropping/opening `paper.pdf` initially resolves to `doc_a` and verifies as `changed`.
    let dropped = register_dropped_paths(h.app.handle(), std::slice::from_ref(&paper_path));
    assert!(dropped.errors.is_empty());
    assert_eq!(dropped.documents.len(), 1);
    assert_eq!(dropped.documents[0].id, doc_a_id);
    assert_eq!(dropped.documents[0].file_hash, doc_a_hash);
    assert_eq!(
        h.ok("verify_document_source", json!({ "documentId": doc_a_id }))["state"],
        "changed"
    );

    // Choice 1: `open_as_new_document` detaches `doc_a` and registers `doc_b`.
    let opened = h.ok("open_as_new_document", json!({ "documentId": doc_a_id }));
    let doc_b_id = opened["document"]["id"].as_str().unwrap().to_owned();
    let doc_b_hash = opened["document"]["fileHash"].as_str().unwrap().to_owned();
    assert_ne!(doc_b_id, doc_a_id);
    assert!(opened["detachedDocument"]["pathDetachedAt"].is_string());
    assert!(opened["document"]["pathDetachedAt"].is_null());
    assert!(h.app.asset_protocol_scope().is_allowed(&paper_path));

    // Old document verifies as `missing` (detached), new document verifies as `ok`.
    assert_eq!(
        h.ok("verify_document_source", json!({ "documentId": doc_a_id }))["state"],
        "missing"
    );
    assert_eq!(
        h.ok("verify_document_source", json!({ "documentId": doc_b_id }))["state"],
        "ok"
    );

    // Old document's records remain untouched; new document has none.
    let graph = h.ok("load_notebook_graph", json!({ "notebookId": nb_id }));
    assert_eq!(graph["annotations"].as_array().unwrap().len(), 1);
    assert_eq!(graph["annotations"][0]["id"], excerpt_a["annotation"]["id"]);
    assert_eq!(graph["annotations"][0]["documentId"], doc_a_id);
    assert_eq!(graph["cards"].as_array().unwrap().len(), 1);
    assert_eq!(graph["cards"][0]["id"], excerpt_a["card"]["id"]);
    let bookmarks = h.ok("list_bookmarks", json!({}));
    assert_eq!(bookmarks.as_array().unwrap().len(), 1);
    assert_eq!(bookmarks[0]["id"], bookmark_a["id"]);

    // Subsequent reopen unchanged resolves to `doc_b`, and later edit in place resolves to `doc_b`.
    let reopened_b = register_and_grant(h.app.handle(), &paper_path).unwrap();
    assert_eq!(reopened_b.id, doc_b_id);
    std::fs::write(&paper_path, "%PDF-1.4\nPaper B edited in place").unwrap();
    let dropped_b_v2 = register_dropped_paths(h.app.handle(), std::slice::from_ref(&paper_path));
    assert_eq!(dropped_b_v2.documents[0].id, doc_b_id);
    assert_eq!(dropped_b_v2.documents[0].file_hash, doc_b_hash);
    assert_eq!(
        h.ok("verify_document_source", json!({ "documentId": doc_b_id }))["state"],
        "changed"
    );

    // Choice 2 ("Use updated file") on `doc_b` updates `doc_b` cleanly.
    let updated_b = h.ok(
        "relink_document",
        json!({ "documentId": doc_b_id, "confirmInPlace": true }),
    );
    assert_eq!(updated_b["document"]["id"], doc_b_id);
    assert_eq!(updated_b["contentChanged"], true);

    // Confirming in place on detached `doc_a` is rejected, while relinking `doc_a`
    // to its moved original file succeeds and restores `ok`.
    let detached_confirm_err = h
        .call(
            "relink_document",
            json!({ "documentId": doc_a_id, "confirmInPlace": true }),
        )
        .unwrap_err();
    assert_eq!(detached_confirm_err["code"], "invalid_graph");

    let relinked_a = relink_and_grant(h.app.handle(), &doc_a_id, &archive_a_path).unwrap();
    assert_eq!(relinked_a.document.id, doc_a_id);
    assert!(!relinked_a.content_changed);
    assert_eq!(relinked_a.document.path_detached_at, None);
    assert!(h.app.asset_protocol_scope().is_allowed(&archive_a_path));
    assert_eq!(
        h.ok("verify_document_source", json!({ "documentId": doc_a_id }))["state"],
        "ok"
    );
}

/// Finding 1 (#234): desktop IPC `open_as_new_document` must refuse managed
/// slots replaced by a symlink or awaiting staged-deletion recovery, keeping
/// the old record bound, creating no new record, and granting no asset scope.
#[test]
fn open_as_new_document_ipc_rejects_blocked_managed_slots_without_granting_scope_234() {
    use synapse_core::domain::{DocumentFormat, ImportDocumentResult};
    use synapse_core::fs_reader::hash_file;

    let h = Harness::new();
    let lib = {
        let state = h.app.state::<AppState>();
        let db = state.database().unwrap();
        db.managed_library().unwrap().clone()
    };

    // Case 1: pending staged-deletion recovery slot overwritten with a new file.
    let pending_orig = b"Managed book awaiting recovery\n";
    let pending_seed = h.dir.path().join("seed-pending-ipc.txt");
    std::fs::write(&pending_seed, pending_orig).unwrap();
    let pending_hash = hash_file(&pending_seed).unwrap();
    std::fs::remove_file(&pending_seed).unwrap();

    let managed_pending_path = lib
        .target_path(DocumentFormat::Txt, &pending_hash, "txt")
        .unwrap();
    std::fs::create_dir_all(managed_pending_path.parent().unwrap()).unwrap();
    std::fs::write(&managed_pending_path, pending_orig).unwrap();

    let pending_doc = {
        let state = h.app.state::<AppState>();
        let mut db = state.database().unwrap();
        let ImportDocumentResult::Created(doc) = db
            .import_document(
                &managed_pending_path,
                &pending_hash,
                "Pending Managed",
                DocumentFormat::Txt,
            )
            .unwrap()
        else {
            panic!("expected Created");
        };
        doc
    };

    let lease = lib.try_acquire_publish_exclusive_lock().unwrap().unwrap();
    let staged = lib
        .stage_managed_file_for_deletion(&managed_pending_path, &lease)
        .unwrap()
        .expect("staged");
    std::mem::forget(staged);
    drop(lease);

    // Replace the pending slot with new bytes; do NOT grant asset scope to it.
    std::fs::write(
        &managed_pending_path,
        b"Replacement bytes in pending slot\n",
    )
    .unwrap();
    assert!(!h.asset_allowed(&managed_pending_path));

    let pending_err = h
        .call(
            "open_as_new_document",
            json!({ "documentId": pending_doc.id }),
        )
        .unwrap_err();
    assert_eq!(pending_err["code"], "io");
    assert!(!h.asset_allowed(&managed_pending_path));
    let docs_after_pending = h.ok("list_documents", json!({}));
    assert_eq!(docs_after_pending.as_array().unwrap().len(), 1);
    assert!(docs_after_pending[0]["pathDetachedAt"].is_null());

    // Case 2 (Unix): managed slot replaced by a symlink pointing to an external file.
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;

        let sym_orig = b"Managed book before symlink replacement\n";
        let sym_seed = h.dir.path().join("seed-sym-ipc.txt");
        std::fs::write(&sym_seed, sym_orig).unwrap();
        let sym_hash = hash_file(&sym_seed).unwrap();
        std::fs::remove_file(&sym_seed).unwrap();

        let managed_sym_path = lib
            .target_path(DocumentFormat::Txt, &sym_hash, "txt")
            .unwrap();
        std::fs::write(&managed_sym_path, sym_orig).unwrap();

        let sym_doc = {
            let state = h.app.state::<AppState>();
            let mut db = state.database().unwrap();
            let ImportDocumentResult::Created(doc) = db
                .import_document(
                    &managed_sym_path,
                    &sym_hash,
                    "Symlink Managed",
                    DocumentFormat::Txt,
                )
                .unwrap()
            else {
                panic!("expected Created");
            };
            doc
        };

        let outside_dir = tempfile::tempdir().unwrap();
        let outside_secret = outside_dir.path().join("outside-ipc-secret.txt");
        std::fs::write(&outside_secret, b"UNREGISTERED OUTSIDE SECRET\n").unwrap();
        let canonical_outside = std::fs::canonicalize(&outside_secret).unwrap();

        std::fs::remove_file(&managed_sym_path).unwrap();
        symlink(&outside_secret, &managed_sym_path).unwrap();

        let sym_err = h
            .call("open_as_new_document", json!({ "documentId": sym_doc.id }))
            .unwrap_err();
        assert_eq!(sym_err["code"], "io");
        assert!(
            !h.asset_allowed(&outside_secret) && !h.asset_allowed(&canonical_outside),
            "symlink target outside managed library must NEVER be granted asset access"
        );
        let docs_after_sym = h.ok("list_documents", json!({}));
        assert_eq!(docs_after_sym.as_array().unwrap().len(), 2);
        let kept = docs_after_sym
            .as_array()
            .unwrap()
            .iter()
            .find(|d| d["id"].as_str() == Some(sym_doc.id.as_str()))
            .unwrap();
        assert!(kept["pathDetachedAt"].is_null());
    }
}

/// Reclaiming an occupied path via native drop or relink must report the
/// displaced document ids directly in the commit payload (#234).
#[test]
fn drop_and_relink_report_detached_document_ids_when_reclaiming_occupied_path_234() {
    let h = Harness::new();
    let paper_path = h.dir.path().join("paper.pdf");
    let bytes_a = b"%PDF-1.4\nPaper A bytes";
    let bytes_b = b"%PDF-1.4\nPaper B bytes";
    std::fs::write(&paper_path, bytes_a).unwrap();

    let doc_a = register_and_grant(h.app.handle(), &paper_path).unwrap();
    std::fs::write(&paper_path, bytes_b).unwrap();
    let opened_b = h.ok("open_as_new_document", json!({ "documentId": doc_a.id }));
    let doc_b_id = opened_b["document"]["id"].as_str().unwrap().to_owned();

    // 1. Native drop restores A at `paper.pdf`, detaching B and reporting B's id.
    std::fs::write(&paper_path, bytes_a).unwrap();
    let drop_payload = register_dropped_paths(h.app.handle(), std::slice::from_ref(&paper_path));
    assert_eq!(drop_payload.documents.len(), 1);
    assert_eq!(drop_payload.documents[0].id, doc_a.id);
    assert_eq!(drop_payload.detached_document_ids, vec![doc_b_id.clone()]);
    let drop_json = serde_json::to_value(&drop_payload).unwrap();
    assert_eq!(drop_json["detachedDocumentIds"], json!([doc_b_id]));

    // 2. Relink restores B back onto `paper.pdf`, detaching A and reporting A's id.
    std::fs::write(&paper_path, bytes_b).unwrap();
    let relink_result = relink_and_grant(h.app.handle(), &doc_b_id, &paper_path).unwrap();
    assert_eq!(relink_result.document.id, doc_b_id);
    assert_eq!(relink_result.detached_document_ids, vec![doc_a.id.clone()]);
    let relink_json = serde_json::to_value(&relink_result).unwrap();
    assert_eq!(relink_json["detachedDocumentIds"], json!([doc_a.id]));

    // 3. Picker (`register_and_grant_with_detached`) restores A via a directory
    //    alias symlink, detaching B and returning B's id in `PickDocumentResult`.
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        let real_dir = h.dir.path().join("real-dir");
        let alias_dir = h.dir.path().join("alias-dir");
        std::fs::create_dir_all(&real_dir).unwrap();
        symlink(&real_dir, &alias_dir).unwrap();

        let real_paper = real_dir.join("aliased.pdf");
        let alias_paper = alias_dir.join("aliased.pdf");
        let alias_bytes_a = b"%PDF-1.4\nAliased paper A bytes";
        let alias_bytes_b = b"%PDF-1.4\nAliased paper B bytes";
        std::fs::write(&real_paper, alias_bytes_a).unwrap();

        let alias_doc_a = register_and_grant(h.app.handle(), &real_paper).unwrap();
        std::fs::write(&real_paper, alias_bytes_b).unwrap();
        let opened_alias_b = h.ok(
            "open_as_new_document",
            json!({ "documentId": alias_doc_a.id }),
        );
        let alias_doc_b_id = opened_alias_b["document"]["id"]
            .as_str()
            .unwrap()
            .to_owned();

        std::fs::write(&real_paper, alias_bytes_a).unwrap();
        let picked =
            crate::access::register_and_grant_with_detached(h.app.handle(), &alias_paper).unwrap();
        assert_eq!(picked.document.id, alias_doc_a.id);
        assert_eq!(picked.document.path_detached_at, None);
        assert_eq!(picked.detached_document_ids, vec![alias_doc_b_id.clone()]);
        let picked_json = serde_json::to_value(&picked).unwrap();
        assert_eq!(picked_json["detachedDocumentIds"], json!([alias_doc_b_id]));
    }
}
