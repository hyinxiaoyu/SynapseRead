//! Persistent device-specific pairing records and HMAC-SHA256 challenge-response
//! proof verification for opt-in code-free LAN reconnect (ADR 0008, #244).
//!
//! Security boundary:
//! - Persistent pairing credentials are retained separately from active
//!   ephemeral bearer sessions.
//! - Trust is bound to `(source_id, pairing_id, receiver_device_id, secret)`
//!   and NEVER to an IPv4 address alone.
//! - Each sharing session generates a fresh 32-byte CSPRNG `ReconnectChallenge`
//!   so reconnect proofs cannot be replayed across sessions.
//! - Code-free reconnect is strictly opt-in on the sharing device and enforced
//!   only while an explicit sharing session is active in the `Listening` state.

use std::fmt;
use std::net::Ipv4Addr;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use sha2::{Digest, Sha256};
use synapse_core::db::Database;
use synapse_core::domain::DEFAULT_LAN_PAIRING_RETENTION_DAYS;

use crate::error::{LanError, LanResult};

const PAIRING_SECRET_BYTES: usize = 32;
const RECONNECT_CHALLENGE_BYTES: usize = 32;
const MAX_OPAQUE_ID_LEN: usize = 128;
const RECONNECT_DOMAIN_SEPARATOR: &str = "synapseread-lan-reconnect-v1";

/// Injectable wall-clock epoch milliseconds for deterministic retention/expiry
/// tests (`#244`).
pub trait WallClock: Send + Sync {
    fn now_ms(&self) -> i64;
}

/// Production [`WallClock`] backed by [`SystemTime::now`].
#[derive(Debug, Default, Clone, Copy)]
pub struct SystemWallClock;

impl WallClock for SystemWallClock {
    fn now_ms(&self) -> i64 {
        let millis = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        i64::try_from(millis).unwrap_or(i64::MAX)
    }
}

/// 32-byte CSPRNG shared pairing secret encoded as base64url (no pad) with
/// redacting `Debug` implementation (`S-13`).
#[derive(Clone, PartialEq, Eq)]
pub struct PairingSecret(String);

impl PairingSecret {
    pub fn generate() -> LanResult<Self> {
        let mut raw = [0u8; PAIRING_SECRET_BYTES];
        getrandom::fill(&mut raw).map_err(|err| {
            LanError::BindFailed(format!("failed to generate pairing secret entropy: {err}"))
        })?;
        Ok(Self(URL_SAFE_NO_PAD.encode(raw)))
    }

    pub fn from_wire(raw: String) -> LanResult<Self> {
        if raw.is_empty()
            || raw.len() > MAX_OPAQUE_ID_LEN
            || raw
                .bytes()
                .any(|b| !matches!(b, b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_'))
        {
            return Err(LanError::ProtocolIncompatible(
                "source returned malformed pairing secret".into(),
            ));
        }
        Ok(Self(raw))
    }

    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for PairingSecret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("PairingSecret([REDACTED])")
    }
}

/// 32-byte CSPRNG per-session reconnect challenge nonce encoded as base64url
/// (no pad) with redacting `Debug` implementation.
#[derive(Clone, PartialEq, Eq)]
pub struct ReconnectChallenge(String);

impl ReconnectChallenge {
    pub fn generate() -> LanResult<Self> {
        let mut raw = [0u8; RECONNECT_CHALLENGE_BYTES];
        getrandom::fill(&mut raw).map_err(|err| {
            LanError::BindFailed(format!(
                "failed to generate reconnect challenge entropy: {err}"
            ))
        })?;
        Ok(Self(URL_SAFE_NO_PAD.encode(raw)))
    }

    pub fn expose(&self) -> &str {
        &self.0
    }

    pub fn constant_time_matches(&self, candidate: &str) -> bool {
        constant_time_eq_slice(self.0.as_bytes(), candidate.as_bytes())
    }
}

impl fmt::Debug for ReconnectChallenge {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("ReconnectChallenge([REDACTED])")
    }
}

/// Pairing record issued once on successful code-based pairing (`POST /v1/pair`)
/// when the receiver supplies an opaque `clientDeviceId`.
#[derive(Clone, PartialEq, Eq)]
pub struct IssuedPairing {
    pub source_id: String,
    pub pairing_id: String,
    pub secret: PairingSecret,
}

impl fmt::Debug for IssuedPairing {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("IssuedPairing")
            .field("source_id", &self.source_id)
            .field("pairing_id", &self.pairing_id)
            .field("secret", &"[REDACTED]")
            .finish()
    }
}

/// Verified trusted-reconnect identity returned by [`TrustedPairingStore`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedReconnect {
    pub pairing_id: String,
}

/// Validates an opaque device/source/pairing identifier (`1..=128` ASCII
/// `[A-Za-z0-9_-]` characters). Never accepts hostnames with dots or spaces.
pub fn is_valid_opaque_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_OPAQUE_ID_LEN
        && value
            .bytes()
            .all(|b| matches!(b, b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_'))
}

/// Pure-Rust RFC 2104 HMAC-SHA256 using the workspace `sha2` crate.
pub fn hmac_sha256(key: &[u8], message: &[u8]) -> [u8; 32] {
    const BLOCK_SIZE: usize = 64;
    let mut key_block = [0u8; BLOCK_SIZE];
    if key.len() > BLOCK_SIZE {
        let hashed = Sha256::digest(key);
        key_block[..32].copy_from_slice(&hashed);
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }

    let mut o_key_pad = [0x5cu8; BLOCK_SIZE];
    let mut i_key_pad = [0x36u8; BLOCK_SIZE];
    for idx in 0..BLOCK_SIZE {
        o_key_pad[idx] ^= key_block[idx];
        i_key_pad[idx] ^= key_block[idx];
    }

    let mut inner = Sha256::new();
    inner.update(i_key_pad);
    inner.update(message);
    let inner_digest = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(o_key_pad);
    outer.update(inner_digest);
    let outer_digest = outer.finalize();

    let mut out = [0u8; 32];
    out.copy_from_slice(&outer_digest);
    out
}

/// Computes the domain-separated HMAC-SHA256 reconnect proof encoded as
/// base64url (no pad).
pub fn compute_reconnect_proof(
    secret: &str,
    source_id: &str,
    pairing_id: &str,
    client_device_id: &str,
    challenge: &str,
) -> String {
    let message = format!(
        "{RECONNECT_DOMAIN_SEPARATOR}\n{source_id}\n{pairing_id}\n{client_device_id}\n{challenge}"
    );
    let mac = hmac_sha256(secret.as_bytes(), message.as_bytes());
    URL_SAFE_NO_PAD.encode(mac)
}

/// Verifies a candidate base64url reconnect proof in constant time.
pub fn verify_reconnect_proof(
    secret: &str,
    source_id: &str,
    pairing_id: &str,
    client_device_id: &str,
    challenge: &str,
    candidate_proof: &str,
) -> bool {
    let Ok(candidate_bytes) = URL_SAFE_NO_PAD.decode(candidate_proof) else {
        return false;
    };
    if candidate_bytes.len() != 32 {
        return false;
    }
    let message = format!(
        "{RECONNECT_DOMAIN_SEPARATOR}\n{source_id}\n{pairing_id}\n{client_device_id}\n{challenge}"
    );
    let expected = hmac_sha256(secret.as_bytes(), message.as_bytes());
    constant_time_eq_slice(&expected, &candidate_bytes)
}

fn constant_time_eq_slice(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Persistence adapter invoked by [`crate::session::SessionManager`] for
/// source-side trusted device records (`#244`).
pub trait TrustedPairingStore: Send + Sync {
    fn source_id(&self) -> LanResult<String>;

    fn record_code_pairing(
        &self,
        receiver_device_id: &str,
        peer_ip: Ipv4Addr,
    ) -> LanResult<IssuedPairing>;

    fn verify_reconnect(
        &self,
        pairing_id: &str,
        receiver_device_id: &str,
        challenge: &str,
        proof: &str,
        peer_ip: Ipv4Addr,
    ) -> LanResult<VerifiedReconnect>;
}

/// SQLite-backed [`TrustedPairingStore`] using `synapse-core` persistence and
/// an injectable [`WallClock`].
pub struct SqliteTrustedPairingStore {
    db: Arc<Mutex<Database>>,
    clock: Arc<dyn WallClock>,
    default_retention_days: u32,
}

impl SqliteTrustedPairingStore {
    pub fn new(db: Arc<Mutex<Database>>) -> Self {
        Self::with_clock(
            db,
            Arc::new(SystemWallClock),
            DEFAULT_LAN_PAIRING_RETENTION_DAYS,
        )
    }

    pub fn with_clock(
        db: Arc<Mutex<Database>>,
        clock: Arc<dyn WallClock>,
        default_retention_days: u32,
    ) -> Self {
        Self {
            db,
            clock,
            default_retention_days,
        }
    }

    fn lock_db(&self) -> std::sync::MutexGuard<'_, Database> {
        self.db
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

impl TrustedPairingStore for SqliteTrustedPairingStore {
    fn source_id(&self) -> LanResult<String> {
        let mut db = self.lock_db();
        Ok(db.get_or_create_lan_device_id()?)
    }

    fn record_code_pairing(
        &self,
        receiver_device_id: &str,
        peer_ip: Ipv4Addr,
    ) -> LanResult<IssuedPairing> {
        if !is_valid_opaque_id(receiver_device_id) {
            return Err(LanError::AuthInvalid);
        }
        let secret = PairingSecret::generate()?;
        let pairing_id = generate_opaque_id()?;
        let now_ms = self.clock.now_ms();
        let peer_ip_str = peer_ip.to_string();

        let mut db = self.lock_db();
        let source_id = db.get_or_create_lan_device_id()?;
        db.upsert_lan_trusted_receiver(
            &pairing_id,
            receiver_device_id,
            secret.expose(),
            self.default_retention_days,
            &peer_ip_str,
            now_ms,
        )?;
        Ok(IssuedPairing {
            source_id,
            pairing_id,
            secret,
        })
    }

    fn verify_reconnect(
        &self,
        pairing_id: &str,
        receiver_device_id: &str,
        challenge: &str,
        proof: &str,
        peer_ip: Ipv4Addr,
    ) -> LanResult<VerifiedReconnect> {
        if !is_valid_opaque_id(pairing_id) || !is_valid_opaque_id(receiver_device_id) {
            return Err(LanError::CodeRequired);
        }
        let now_ms = self.clock.now_ms();
        let peer_ip_str = peer_ip.to_string();

        let mut db = self.lock_db();
        let source_id = db.get_or_create_lan_device_id()?;
        let Some(record) =
            db.get_lan_trusted_receiver_for_reconnect(pairing_id, receiver_device_id, now_ms)?
        else {
            return Err(LanError::CodeRequired);
        };
        if !record.info.allow_code_free_reconnect || record.info.expires_at_ms <= now_ms {
            return Err(LanError::CodeRequired);
        }
        if !verify_reconnect_proof(
            &record.secret_b64,
            &source_id,
            &record.info.pairing_id,
            &record.receiver_device_id,
            challenge,
            proof,
        ) {
            return Err(LanError::CodeRequired);
        }

        db.touch_lan_trusted_receiver_connected(&record.info.pairing_id, &peer_ip_str, now_ms)?;
        Ok(VerifiedReconnect {
            pairing_id: record.info.pairing_id,
        })
    }
}

fn generate_opaque_id() -> LanResult<String> {
    let mut raw = [0u8; 16];
    getrandom::fill(&mut raw).map_err(|err| {
        LanError::BindFailed(format!("failed to generate pairing id entropy: {err}"))
    })?;
    Ok(URL_SAFE_NO_PAD.encode(raw))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex_encode(bytes: &[u8]) -> String {
        let mut out = String::with_capacity(bytes.len() * 2);
        for byte in bytes {
            use std::fmt::Write as _;
            let _ = write!(out, "{byte:02x}");
        }
        out
    }

    #[test]
    fn hmac_sha256_matches_rfc_4231_vectors() {
        // Test Case 1: 20-byte key of 0x0b, message "Hi There"
        let key1 = [0x0bu8; 20];
        let mac1 = hmac_sha256(&key1, b"Hi There");
        assert_eq!(
            hex_encode(&mac1),
            "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7"
        );

        // Test Case 2: key "Jefe", message "what do ya want for nothing?"
        let mac2 = hmac_sha256(b"Jefe", b"what do ya want for nothing?");
        assert_eq!(
            hex_encode(&mac2),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );

        // Test Case 6: 131-byte key (longer than SHA-256 block size of 64 bytes)
        let key6 = [0xaau8; 131];
        let mac6 = hmac_sha256(
            &key6,
            b"Test Using Larger Than Block-Size Key - Hash Key First",
        );
        assert_eq!(
            hex_encode(&mac6),
            "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54"
        );
    }

    #[test]
    fn reconnect_proof_binds_source_pairing_device_and_challenge() {
        let secret = PairingSecret::generate().expect("secret");
        let challenge = ReconnectChallenge::generate().expect("challenge");
        assert!(!format!("{secret:?}").contains(secret.expose()));
        assert!(!format!("{challenge:?}").contains(challenge.expose()));

        let proof = compute_reconnect_proof(
            secret.expose(),
            "source-1",
            "pair-1",
            "device-1",
            challenge.expose(),
        );
        assert!(verify_reconnect_proof(
            secret.expose(),
            "source-1",
            "pair-1",
            "device-1",
            challenge.expose(),
            &proof
        ));

        // Any tampered input invalidates the proof.
        assert!(!verify_reconnect_proof(
            secret.expose(),
            "source-2",
            "pair-1",
            "device-1",
            challenge.expose(),
            &proof
        ));
        assert!(!verify_reconnect_proof(
            secret.expose(),
            "source-1",
            "pair-2",
            "device-1",
            challenge.expose(),
            &proof
        ));
        assert!(!verify_reconnect_proof(
            secret.expose(),
            "source-1",
            "pair-1",
            "device-2",
            challenge.expose(),
            &proof
        ));
        assert!(!verify_reconnect_proof(
            secret.expose(),
            "source-1",
            "pair-1",
            "device-1",
            "different-challenge",
            &proof
        ));
        assert!(!verify_reconnect_proof(
            "wrong-secret",
            "source-1",
            "pair-1",
            "device-1",
            challenge.expose(),
            &proof
        ));
    }

    #[test]
    fn opaque_id_validation_rejects_hostnames_and_control_chars() {
        assert!(is_valid_opaque_id("550e8400-e29b-41d4-a716-446655440000"));
        assert!(is_valid_opaque_id("abc_DEF-123"));
        assert!(!is_valid_opaque_id(""));
        assert!(!is_valid_opaque_id("macbook.local"));
        assert!(!is_valid_opaque_id("my device"));
        assert!(!is_valid_opaque_id(&"a".repeat(129)));
    }
}
