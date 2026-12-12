//! Opt-in release smoke harness for repeatable native WKWebView M4 performance checks (#204).
//!
//! Compiled ONLY when `--features perf-smoke` is passed and activated ONLY when
//! `SYNAPSE_PERF_SMOKE_CONFIG` points to a JSON scenario file. Standard builds
//! never compile or expose this module.

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Instant;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tauri::{AppHandle, Manager, Runtime};

use crate::access;
use crate::error::{IpcError, IpcResult};
use crate::state::AppState;

/// Environment variable pointing to the JSON config file for one smoke run.
pub const CONFIG_ENV: &str = "SYNAPSE_PERF_SMOKE_CONFIG";

/// Injected into the main webview ONLY when `perf-smoke` is compiled and active.
pub const DRIVER_SCRIPT: &str = include_str!("perf_smoke_driver.js");

const DEFAULT_TIMEOUT_MS: u64 = 240_000;

fn default_timeout_ms() -> u64 {
    DEFAULT_TIMEOUT_MS
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PerfSmokeQuery {
    pub id: String,
    pub label: String,
    pub kind: String,
    pub query: String,
    #[serde(default)]
    pub expected_min_matches: Option<usize>,
    #[serde(default)]
    pub expected_max_matches: Option<usize>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PerfSmokeConfig {
    pub data_dir: PathBuf,
    pub report_path: PathBuf,
    pub case: String,
    pub fixture_path: PathBuf,
    #[serde(default)]
    pub fixture_sha256: Option<String>,
    pub first_paint_expect_text: String,
    pub jump_target: String,
    pub jump_expect_text: String,
    pub queries: Vec<PerfSmokeQuery>,
    #[serde(default = "default_timeout_ms")]
    pub timeout_ms: u64,
}

/// Sanitized plan handed to the webview. Never includes filesystem paths (ADR 0001).
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PerfSmokePlan {
    pub case: String,
    pub document_id: String,
    pub first_paint_expect_text: String,
    pub jump_target: String,
    pub jump_expect_text: String,
    pub queries: Vec<PerfSmokeQuery>,
    pub timeout_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CheckpointRecord {
    label: String,
    elapsed_ms: f64,
}

pub struct PerfSmokeState {
    report_path: Option<PathBuf>,
    plan: Option<PerfSmokePlan>,
    started_at: Instant,
    registration_ms: Option<f64>,
    checkpoints: Mutex<Vec<CheckpointRecord>>,
}

impl PerfSmokeState {
    pub fn inactive() -> Self {
        Self {
            report_path: None,
            plan: None,
            started_at: Instant::now(),
            registration_ms: None,
            checkpoints: Mutex::new(Vec::new()),
        }
    }

    pub fn active(report_path: PathBuf, plan: PerfSmokePlan, registration_ms: f64) -> Self {
        Self {
            report_path: Some(report_path),
            plan: Some(plan),
            started_at: Instant::now(),
            registration_ms: Some(registration_ms),
            checkpoints: Mutex::new(Vec::new()),
        }
    }
}

pub fn load_config_from_env() -> Result<Option<PerfSmokeConfig>, String> {
    let Ok(raw_path) = std::env::var(CONFIG_ENV) else {
        return Ok(None);
    };
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    load_config_from_path(Path::new(trimmed)).map(Some)
}

pub fn load_config_from_path(path: &Path) -> Result<PerfSmokeConfig, String> {
    let contents = std::fs::read_to_string(path).map_err(|error| {
        format!(
            "failed to read perf-smoke config {}: {error}",
            path.display()
        )
    })?;
    let config: PerfSmokeConfig = serde_json::from_str(&contents)
        .map_err(|error| format!("invalid perf-smoke config {}: {error}", path.display()))?;
    validate_config(&config)?;
    Ok(config)
}

fn validate_config(config: &PerfSmokeConfig) -> Result<(), String> {
    if config.case != "txt" && config.case != "txt-restored" && config.case != "pdf" {
        return Err(format!(
            "unsupported perf-smoke case '{}'; expected 'txt', 'txt-restored', or 'pdf'",
            config.case
        ));
    }
    if config.case != "txt-restored" && config.queries.is_empty() {
        return Err("perf-smoke config must include at least one query".to_string());
    }
    if let Some(hash) = &config.fixture_sha256
        && !is_valid_sha256(hash)
    {
        return Err("fixtureSha256 must be a 64-character hexadecimal SHA-256 digest".to_string());
    }
    Ok(())
}

fn is_valid_sha256(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

/// Registers the configured fixture into the isolated database without warming
/// the OS page cache when `fixtureSha256` is supplied, then grants asset scope
/// and marks the document as recent so the Welcome list shows it immediately.
pub fn prepare_state<R: Runtime>(
    app: &AppHandle<R>,
    config: &PerfSmokeConfig,
) -> Result<PerfSmokeState, String> {
    let start = Instant::now();
    let document = if let Some(hash) = &config.fixture_sha256 {
        let normalized = hash.to_ascii_lowercase();
        let document = {
            let state = app.state::<AppState>();
            let mut db = state.database().map_err(|error| error.to_string())?;
            db.register_document_with_hash(&config.fixture_path, &normalized)
                .map_err(|error| error.to_string())?
        };
        access::grant_documents(app, std::slice::from_ref(&document))
            .map_err(|error| error.message().to_string())?;
        document
    } else {
        access::register_and_grant(app, &config.fixture_path)
            .map_err(|error| error.message().to_string())?
    };

    {
        let state = app.state::<AppState>();
        let db = state.database().map_err(|error| error.to_string())?;
        db.touch_document_opened(&document.id)
            .map_err(|error| error.to_string())?;
        if config.case == "txt-restored" {
            db.save_workspace_session(&synapse_core::domain::WorkspaceSession {
                open_document_ids: vec![document.id.clone()],
                active_document_id: Some(document.id.clone()),
                ..synapse_core::domain::WorkspaceSession::default()
            })
            .map_err(|error| error.to_string())?;
        }
    }

    let registration_ms = round1(start.elapsed().as_secs_f64() * 1000.0);
    let plan = build_plan(config, document.id);
    Ok(PerfSmokeState::active(
        config.report_path.clone(),
        plan,
        registration_ms,
    ))
}

pub fn build_plan(config: &PerfSmokeConfig, document_id: String) -> PerfSmokePlan {
    PerfSmokePlan {
        case: config.case.clone(),
        document_id,
        first_paint_expect_text: config.first_paint_expect_text.clone(),
        jump_target: config.jump_target.clone(),
        jump_expect_text: config.jump_expect_text.clone(),
        queries: config.queries.clone(),
        timeout_ms: config.timeout_ms,
    }
}

fn round1(value: f64) -> f64 {
    (value * 10.0).round() / 10.0
}

fn write_report_atomically(path: &Path, payload: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| {
            format!(
                "failed to create report directory {}: {error}",
                parent.display()
            )
        })?;
    }
    let tmp_path = path.with_extension("json.tmp");
    std::fs::write(&tmp_path, payload).map_err(|error| {
        format!(
            "failed to write temporary report {}: {error}",
            tmp_path.display()
        )
    })?;
    std::fs::rename(&tmp_path, path).map_err(|error| {
        let _ = std::fs::remove_file(&tmp_path);
        format!("failed to finalize report {}: {error}", path.display())
    })
}

fn merge_report_payload(
    report_json: &str,
    registration_ms: Option<f64>,
    checkpoints: &[CheckpointRecord],
) -> Result<String, String> {
    let mut parsed: Value = serde_json::from_str(report_json)
        .map_err(|error| format!("invalid perf-smoke report JSON: {error}"))?;
    if let Value::Object(ref mut object) = parsed {
        let mut rust_meta = Map::new();
        if let Some(reg_ms) = registration_ms {
            rust_meta.insert("registrationMs".to_string(), Value::from(reg_ms));
        }
        rust_meta.insert(
            "checkpoints".to_string(),
            serde_json::to_value(checkpoints).map_err(|error| error.to_string())?,
        );
        object.insert("rust".to_string(), Value::Object(rust_meta));
    }
    serde_json::to_string_pretty(&parsed)
        .map(|text| format!("{text}\n"))
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub fn perf_smoke_get_plan<R: Runtime>(app: AppHandle<R>) -> Option<PerfSmokePlan> {
    app.state::<PerfSmokeState>().plan.clone()
}

#[tauri::command]
pub fn perf_smoke_checkpoint<R: Runtime>(app: AppHandle<R>, label: String) -> IpcResult<()> {
    let state = app.state::<PerfSmokeState>();
    let elapsed_ms = round1(state.started_at.elapsed().as_secs_f64() * 1000.0);
    eprintln!("[perf-smoke] +{elapsed_ms:.1}ms {label}");
    let mut checkpoints = state
        .checkpoints
        .lock()
        .map_err(|_| IpcError::internal("perf-smoke checkpoint lock poisoned"))?;
    checkpoints.push(CheckpointRecord { label, elapsed_ms });
    Ok(())
}

#[tauri::command]
pub fn perf_smoke_finish<R: Runtime>(
    app: AppHandle<R>,
    report_json: String,
    ok: bool,
) -> IpcResult<()> {
    let state = app.state::<PerfSmokeState>();
    let checkpoints = state
        .checkpoints
        .lock()
        .map_err(|_| IpcError::internal("perf-smoke checkpoint lock poisoned"))?
        .clone();
    let merged = merge_report_payload(&report_json, state.registration_ms, &checkpoints)
        .map_err(IpcError::internal)?;

    if let Some(report_path) = &state.report_path {
        write_report_atomically(report_path, &merged).map_err(IpcError::internal)?;
        eprintln!(
            "[perf-smoke] report written to {} (ok={ok})",
            report_path.display()
        );
    }

    app.exit(if ok { 0 } else { 1 });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_config_json(dir: &Path) -> String {
        serde_json::json!({
            "dataDir": dir.join("data"),
            "reportPath": dir.join("out/report.json"),
            "case": "pdf",
            "fixturePath": dir.join("m4-large-1200p.pdf"),
            "fixtureSha256": "a".repeat(64),
            "firstPaintExpectText": "M4_PDF_FIRST_PAGE_MARKER",
            "jumpTarget": "1200",
            "jumpExpectText": "M4_PDF_JUMP_TARGET_PAGE_1200",
            "queries": [
                {
                    "id": "pdf-low-hit",
                    "label": "Rare needle",
                    "kind": "low-hit",
                    "query": "M4_PDF_NEEDLE_PAGE_1195",
                    "expectedMinMatches": 1,
                    "expectedMaxMatches": 1
                },
                {
                    "id": "pdf-high-hit",
                    "label": "High-hit query",
                    "kind": "high-hit",
                    "query": "synthesis",
                    "expectedMinMatches": 1200
                }
            ]
        })
        .to_string()
    }

    #[test]
    fn loads_valid_config_and_sanitizes_plan_without_paths() {
        let dir = tempfile::tempdir().unwrap();
        let config_path = dir.path().join("config.json");
        std::fs::write(&config_path, sample_config_json(dir.path())).unwrap();

        let config = load_config_from_path(&config_path).unwrap();
        assert_eq!(config.case, "pdf");
        assert_eq!(config.timeout_ms, DEFAULT_TIMEOUT_MS);
        assert_eq!(config.queries.len(), 2);

        let plan = build_plan(&config, "doc-123".to_string());
        let serialized = serde_json::to_string(&plan).unwrap();
        assert!(serialized.contains("\"documentId\":\"doc-123\""));
        assert!(!serialized.contains("m4-large-1200p.pdf"));
        assert!(!serialized.contains("report.json"));
        assert!(!serialized.contains("dataDir"));
    }

    #[test]
    fn rejects_invalid_case_or_sha256() {
        let dir = tempfile::tempdir().unwrap();
        let bad_case = dir.path().join("bad-case.json");
        std::fs::write(
            &bad_case,
            sample_config_json(dir.path()).replace("\"pdf\"", "\"epub\""),
        )
        .unwrap();
        assert!(load_config_from_path(&bad_case).is_err());

        let bad_hash = dir.path().join("bad-hash.json");
        std::fs::write(
            &bad_hash,
            sample_config_json(dir.path()).replace(&"a".repeat(64), "not-a-hash"),
        )
        .unwrap();
        assert!(load_config_from_path(&bad_hash).is_err());

        let restored_path = dir.path().join("txt-restored.json");
        let restored_json = serde_json::json!({
            "dataDir": dir.path().join("data"),
            "reportPath": dir.path().join("out/report.json"),
            "case": "txt-restored",
            "fixturePath": dir.path().join("m4-large-2gib.txt"),
            "fixtureSha256": "b".repeat(64),
            "firstPaintExpectText": "M4_TXT_FIRST_LINE",
            "jumpTarget": "28000000",
            "jumpExpectText": "M4_TXT_JUMP",
            "queries": []
        })
        .to_string();
        std::fs::write(&restored_path, restored_json).unwrap();
        let restored = load_config_from_path(&restored_path).unwrap();
        assert_eq!(restored.case, "txt-restored");
        assert!(restored.queries.is_empty());
    }

    #[test]
    fn merges_rust_metadata_and_writes_report_atomically() {
        let dir = tempfile::tempdir().unwrap();
        let report_path = dir.path().join("nested/report.json");
        let merged = merge_report_payload(
            r#"{"ok":true,"case":"txt"}"#,
            Some(4.2),
            &[CheckpointRecord {
                label: "after-open".to_string(),
                elapsed_ms: 120.5,
            }],
        )
        .unwrap();

        write_report_atomically(&report_path, &merged).unwrap();
        let parsed: Value =
            serde_json::from_str(&std::fs::read_to_string(&report_path).unwrap()).unwrap();
        assert_eq!(parsed["ok"], true);
        assert_eq!(parsed["rust"]["registrationMs"], 4.2);
        assert_eq!(parsed["rust"]["checkpoints"][0]["label"], "after-open");
    }
}
