//! Dedicated `/v1` LAN sync wire DTOs (ADR 0008, `OD-9`, `T-14`).
//!
//! These types are intentionally decoupled from `synapse_core::domain::Document`
//! so local filesystem paths, `last_opened_at`, usage timestamps, annotations,
//! MindMap data, reading preferences, and OS device/host names can never be
//! serialized over the wire.
//!
//! Compatibility rule: within `/v1`, fields are only added and receivers ignore
//! unknown fields, so none of these DTOs use `deny_unknown_fields`.

use std::fmt;

use serde::{Deserialize, Serialize};
use synapse_core::domain::{AnchorLocation, DocumentFormat};

pub use crate::http::ErrorResponseBody;
use crate::session::SharePermissions;

/// Session availability state reported in `GET /v1/hello` independently from
/// protocol version/capabilities (`#244`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum HelloSessionState {
    Listening,
    Paired,
    CodeLocked,
    Off,
    #[serde(other)]
    Unknown,
}

/// `GET /v1/hello` response payload (unauthenticated; never includes OS
/// device/host names per `OD-9`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HelloResponse {
    pub protocol: u32,
    pub min_protocol: u32,
    pub app: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_state: Option<HelloSessionState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reconnect_challenge: Option<String>,
}

/// `POST /v1/pair/start` request payload (RFC 9382 SPAKE2 Round 1, `#244`).
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairStartRequest {
    pub client_device_id: String,
    pub client_share: String,
}

impl fmt::Debug for PairStartRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PairStartRequest")
            .field("client_device_id", &self.client_device_id)
            .field("client_share", &"[REDACTED]")
            .finish()
    }
}

/// `POST /v1/pair/start` response payload (RFC 9382 SPAKE2 Round 1, `#244`).
/// Never emits a key confirmation MAC before the client proves knowledge of
/// the 6-digit code in Round 2.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairStartResponse {
    pub attempt_id: String,
    pub server_share: String,
}

impl fmt::Debug for PairStartResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PairStartResponse")
            .field("attempt_id", &self.attempt_id)
            .field("server_share", &"[REDACTED]")
            .finish()
    }
}

/// `POST /v1/pair` request payload.
///
/// Supports two mutually exclusive modes:
/// 1. **PAKE-authenticated registration (`#244`)**: supplies `attemptId`,
///    `clientDeviceId`, `clientPublicKey`, `keyProof`, and `confirmA` (no
///    plaintext `code`), cryptographically binding the receiver's Ed25519
///    public key via RFC 9382 SPAKE2 over the 6-digit pairing code.
/// 2. **Legacy ephemeral-only pairing**: supplies `code` only and establishes
///    a single ephemeral session without registering any persistent device key.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempt_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_device_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_public_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_proof: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confirm_a: Option<String>,
}

impl fmt::Debug for PairRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PairRequest")
            .field("code", &self.code.as_ref().map(|_| "[REDACTED]"))
            .field("attempt_id", &self.attempt_id)
            .field("client_device_id", &self.client_device_id)
            .field("client_public_key", &self.client_public_key)
            .field("key_proof", &self.key_proof.as_ref().map(|_| "[REDACTED]"))
            .field("confirm_a", &self.confirm_a.as_ref().map(|_| "[REDACTED]"))
            .finish()
    }
}

/// Non-secret pairing metadata returned once inside `POST /v1/pair` when the
/// receiver registered an Ed25519 public key via SPAKE2 (#244). Contains zero
/// private keys or reusable authentication material.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IssuedPairingWire {
    pub source_id: String,
    pub pairing_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_confirm: Option<String>,
}

impl fmt::Debug for IssuedPairingWire {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("IssuedPairingWire")
            .field("source_id", &self.source_id)
            .field("pairing_id", &self.pairing_id)
            .field(
                "server_confirm",
                &self.server_confirm.as_ref().map(|_| "[REDACTED]"),
            )
            .finish()
    }
}

/// `POST /v1/pair` and `POST /v1/reconnect` success response payload.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairResponse {
    pub token: String,
    pub idle_timeout_seconds: u64,
    pub permissions: SharePermissions,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pairing: Option<IssuedPairingWire>,
}

impl fmt::Debug for PairResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PairResponse")
            .field("token", &"[REDACTED]")
            .field("idle_timeout_seconds", &self.idle_timeout_seconds)
            .field("permissions", &self.permissions)
            .field("pairing", &self.pairing)
            .finish()
    }
}

/// `POST /v1/reconnect` request payload (#244).
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReconnectRequest {
    pub pairing_id: String,
    pub client_device_id: String,
    pub challenge: String,
    pub proof: String,
}

impl fmt::Debug for ReconnectRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ReconnectRequest")
            .field("pairing_id", &self.pairing_id)
            .field("client_device_id", &self.client_device_id)
            .field("challenge", &"[REDACTED]")
            .field("proof", &"[REDACTED]")
            .finish()
    }
}

/// `GET /v1/catalog` response payload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogResponse {
    pub books: Vec<CatalogBook>,
}

/// Privacy-filtered book entry in `GET /v1/catalog` (ADR 0008).
///
/// `has_position` is included only when `permissions.positions` is enabled;
/// `bookmark_count` is included only when `permissions.bookmarks` is enabled.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogBook {
    pub id: String,
    pub title: String,
    pub format: DocumentFormat,
    pub extension: String,
    pub size_bytes: u64,
    pub file_available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub has_position: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bookmark_count: Option<u64>,
}

/// `GET /v1/books/{sha256}/position` response payload (`200 OK`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PositionResponse {
    pub anchor: AnchorLocation,
    #[serde(default)]
    pub progress: Option<f64>,
}

/// `GET /v1/books/{sha256}/bookmarks` response payload (`200 OK`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookmarksResponse {
    pub bookmarks: Vec<WireBookmark>,
}

/// Privacy-filtered bookmark entry in `GET /v1/books/{sha256}/bookmarks`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WireBookmark {
    pub anchor: AnchorLocation,
    pub label: String,
    pub created_at: String,
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use serde::de::DeserializeOwned;
    use serde_json::Value;

    use super::*;

    const FORBIDDEN_KEYS: &[&str] = &[
        "filePath",
        "file_path",
        "path",
        "localPath",
        "lastOpenedAt",
        "last_opened_at",
        "deviceName",
        "device_name",
        "hostname",
        "hostName",
        "host_name",
        "computerName",
        "annotations",
        "highlights",
        "notes",
        "captures",
        "cards",
        "edges",
        "readingPreferences",
        "pdfLayout",
    ];

    const FORBIDDEN_VALUE_SUBSTRINGS: &[&str] = &[
        "/Users/",
        "/home/",
        "C:\\",
        "\\Users\\",
        "/var/",
        "/tmp/",
        ".local",
    ];

    #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct PairFixture {
        request: PairRequest,
        response: PairResponse,
    }

    #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct ReconnectFixture {
        request: ReconnectRequest,
        response: PairResponse,
    }

    fn fixture_dir() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/contract/lan-sync-v1")
    }

    fn load_fixture_value(name: &str) -> Value {
        let path = fixture_dir().join(name);
        let raw = std::fs::read_to_string(&path).unwrap_or_else(|err| {
            panic!("failed to read golden fixture {}: {err}", path.display())
        });
        serde_json::from_str(&raw).unwrap_or_else(|err| {
            panic!("failed to parse golden fixture {}: {err}", path.display())
        })
    }

    fn assert_no_forbidden_fields(value: &Value, context: &str) {
        match value {
            Value::Object(map) => {
                for (key, child) in map {
                    assert!(
                        !FORBIDDEN_KEYS.contains(&key.as_str()),
                        "forbidden wire key '{key}' found in {context}"
                    );
                    assert_no_forbidden_fields(child, context);
                }
            }
            Value::Array(items) => {
                for item in items {
                    assert_no_forbidden_fields(item, context);
                }
            }
            Value::String(text) => {
                for needle in FORBIDDEN_VALUE_SUBSTRINGS {
                    assert!(
                        !text.contains(needle),
                        "forbidden path/host substring '{needle}' found in {context}: {text}"
                    );
                }
            }
            _ => {}
        }
    }

    fn assert_round_trip<T>(fixture_name: &str) -> T
    where
        T: Serialize + DeserializeOwned,
    {
        let original = load_fixture_value(fixture_name);
        assert_no_forbidden_fields(&original, fixture_name);

        let typed: T = serde_json::from_value(original.clone())
            .unwrap_or_else(|err| panic!("failed to deserialize {fixture_name}: {err}"));
        let reserialized = serde_json::to_value(&typed)
            .unwrap_or_else(|err| panic!("failed to reserialize {fixture_name}: {err}"));
        assert_eq!(
            reserialized, original,
            "golden fixture {fixture_name} must round-trip without drift"
        );
        assert_no_forbidden_fields(&reserialized, fixture_name);
        typed
    }

    #[test]
    fn golden_fixtures_round_trip_and_pass_t14_privacy_checks() {
        let hello: HelloResponse = assert_round_trip("hello.json");
        assert_eq!(hello.protocol, 1);
        assert_eq!(hello.min_protocol, 1);
        assert_eq!(hello.app, "synapseread");

        let pair: PairFixture = assert_round_trip("pair.json");
        let code = pair.request.code.as_deref().expect("pair fixture has code");
        assert_eq!(code.len(), 6);
        assert!(!format!("{:?}", pair.request).contains(code));
        assert!(!format!("{:?}", pair.response).contains(&pair.response.token));

        let reconnect: ReconnectFixture = assert_round_trip("reconnect.json");
        assert!(!format!("{:?}", reconnect.request).contains(&reconnect.request.challenge));
        assert!(!format!("{:?}", reconnect.request).contains(&reconnect.request.proof));
        assert!(!format!("{:?}", reconnect.response).contains(&reconnect.response.token));

        let catalog: CatalogResponse = assert_round_trip("catalog.json");
        assert_eq!(catalog.books.len(), 3);
        // R2-01: Markdown-as-TXT book preserves `.md` extension under `txt` format.
        assert_eq!(catalog.books[1].format, DocumentFormat::Txt);
        assert_eq!(catalog.books[1].extension, "md");
        assert!(
            synapse_core::library::validate_extension(
                catalog.books[1].format,
                &catalog.books[1].extension
            )
            .is_ok()
        );

        let position: PositionResponse = assert_round_trip("position.json");
        assert_eq!(position.progress, Some(0.42));

        let bookmarks: BookmarksResponse = assert_round_trip("bookmarks.json");
        assert_eq!(bookmarks.bookmarks.len(), 2);

        let error: ErrorResponseBody = assert_round_trip("error.json");
        assert_eq!(error.code, "lan_source_changed");
    }

    #[test]
    fn catalog_book_omits_optional_permission_fields_when_none() {
        let book = CatalogBook {
            id: "a".repeat(64),
            title: "Scoped Book".into(),
            format: DocumentFormat::Pdf,
            extension: "pdf".into(),
            size_bytes: 1234,
            file_available: true,
            has_position: None,
            bookmark_count: None,
        };
        let value = serde_json::to_value(&book).expect("serialize");
        let obj = value.as_object().expect("json object");
        assert!(!obj.contains_key("hasPosition"));
        assert!(!obj.contains_key("bookmarkCount"));
        assert_no_forbidden_fields(&value, "scoped CatalogBook");
    }

    #[test]
    fn wire_dtos_ignore_unknown_future_v1_fields() {
        let hello: HelloResponse = serde_json::from_str(
            r#"{"protocol":1,"minProtocol":1,"app":"synapseread","futureField":true}"#,
        )
        .expect("hello ignores unknown field");
        assert_eq!(hello.protocol, 1);

        let catalog: CatalogResponse = serde_json::from_str(
            r#"{"books":[{"id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","title":"T","format":"pdf","extension":"pdf","sizeBytes":10,"fileAvailable":true,"futureField":"ok"}],"extra":123}"#,
        )
        .expect("catalog ignores unknown fields");
        assert_eq!(catalog.books.len(), 1);
        assert_eq!(catalog.books[0].has_position, None);
        assert_eq!(catalog.books[0].bookmark_count, None);

        let pos: PositionResponse = serde_json::from_str(
            r#"{"anchor":{"format":"txt","startByteOffset":0,"endByteOffset":10,"lineIndex":0},"progress":null,"futureField":42}"#,
        )
        .expect("position ignores unknown fields");
        assert_eq!(pos.progress, None);

        let bms: BookmarksResponse = serde_json::from_str(
            r#"{"bookmarks":[{"anchor":{"format":"txt","startByteOffset":0,"endByteOffset":10,"lineIndex":0},"label":"L","createdAt":"2026-05-01T00:00:00Z","futureField":1}],"extra":[]}"#,
        )
        .expect("bookmarks ignores unknown fields");
        assert_eq!(bms.bookmarks.len(), 1);
    }
}
