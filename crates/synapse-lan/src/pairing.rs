//! Persistent device-specific Ed25519 public-key pairing records and
//! challenge-response signature verification for opt-in code-free LAN
//! reconnect (ADR 0008, #244).
//!
//! Security boundary:
//! - Persistent pairing records are retained separately from active ephemeral
//!   bearer sessions.
//! - The receiver generates an Ed25519 keypair locally and NEVER transmits its
//!   private key over the network — neither during initial code-based pairing
//!   (`POST /v1/pair`) nor during reconnect (`POST /v1/reconnect`).
//! - Initial code-based pairing registers only the receiver's Ed25519 public
//!   key after verifying a Proof-of-Possession signature bound to the session's
//!   fresh random challenge. Plaintext HTTP traffic on `POST /v1/pair` carries
//!   zero long-term secret material usable for subsequent session authentication.
//! - Trust is bound to `(source_id, pairing_id, receiver_device_id, public_key)`
//!   and NEVER to an IPv4 address alone.
//! - Each sharing session generates a fresh 32-byte CSPRNG `ReconnectChallenge`
//!   so captured reconnect signatures cannot be replayed across sessions.
//! - Code-free reconnect is strictly opt-in on the sharing device and enforced
//!   only while an explicit sharing session is active in the `Listening` state.

use std::fmt;
use std::net::Ipv4Addr;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use ed25519_dalek::{Signature, Signer as _, SigningKey, VerifyingKey};
use synapse_core::db::Database;
use synapse_core::domain::DEFAULT_LAN_PAIRING_RETENTION_DAYS;

use crate::error::{LanError, LanResult};

const SIGNING_KEY_BYTES: usize = 32;
const VERIFYING_KEY_BYTES: usize = 32;
const SIGNATURE_BYTES: usize = 64;
const RECONNECT_CHALLENGE_BYTES: usize = 32;
const MAX_OPAQUE_ID_LEN: usize = 128;
const PAIR_POP_DOMAIN_SEPARATOR: &str = "synapseread-lan-pair-v1";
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

/// Receiver-local Ed25519 signing key with redacting `Debug` implementation
/// (`S-13`). Generated from OS CSPRNG and stored exclusively in the receiver's
/// local SQLite database; never transmitted over the network or IPC.
#[derive(Clone)]
pub struct DeviceSigningKey {
    inner: SigningKey,
}

impl DeviceSigningKey {
    /// Generates a fresh 32-byte CSPRNG Ed25519 signing key.
    pub fn generate() -> LanResult<Self> {
        let mut seed = [0u8; SIGNING_KEY_BYTES];
        getrandom::fill(&mut seed).map_err(|err| {
            LanError::BindFailed(format!("failed to generate Ed25519 key entropy: {err}"))
        })?;
        Ok(Self {
            inner: SigningKey::from_bytes(&seed),
        })
    }

    /// Reconstructs a [`DeviceSigningKey`] from a locally persisted base64url
    /// (no pad) 32-byte seed.
    pub fn from_private_key_b64(encoded: &str) -> LanResult<Self> {
        let bytes = URL_SAFE_NO_PAD
            .decode(encoded)
            .map_err(|_| LanError::CodeRequired)?;
        let seed: [u8; SIGNING_KEY_BYTES] = bytes.try_into().map_err(|_| LanError::CodeRequired)?;
        Ok(Self {
            inner: SigningKey::from_bytes(&seed),
        })
    }

    /// Encodes the 32-byte Ed25519 seed as base64url (no pad) solely for
    /// receiver-local SQLite persistence.
    pub fn to_private_key_b64(&self) -> String {
        URL_SAFE_NO_PAD.encode(self.inner.to_bytes())
    }

    /// Returns the corresponding 32-byte Ed25519 public (verifying) key encoded
    /// as base64url (no pad). Safe to transmit during pairing.
    pub fn public_key_b64(&self) -> String {
        URL_SAFE_NO_PAD.encode(self.inner.verifying_key().to_bytes())
    }

    /// Signs a domain-separated Proof-of-Possession over the session challenge
    /// during code-based `POST /v1/pair`.
    pub fn sign_pair_proof(
        &self,
        source_id: &str,
        client_device_id: &str,
        challenge: &str,
    ) -> String {
        let public_key_b64 = self.public_key_b64();
        let message = pair_pop_message(source_id, client_device_id, challenge, &public_key_b64);
        let sig = self.inner.sign(message.as_bytes());
        URL_SAFE_NO_PAD.encode(sig.to_bytes())
    }

    /// Signs a domain-separated reconnect challenge for `POST /v1/reconnect`.
    pub fn sign_reconnect_proof(
        &self,
        source_id: &str,
        pairing_id: &str,
        client_device_id: &str,
        challenge: &str,
    ) -> String {
        let message = reconnect_message(source_id, pairing_id, client_device_id, challenge);
        let sig = self.inner.sign(message.as_bytes());
        URL_SAFE_NO_PAD.encode(sig.to_bytes())
    }
}

impl fmt::Debug for DeviceSigningKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DeviceSigningKey")
            .field("public_key_b64", &self.public_key_b64())
            .field("private_key", &"[REDACTED]")
            .finish()
    }
}

/// 32-byte CSPRNG per-session challenge nonce encoded as base64url (no pad)
/// with redacting `Debug` implementation.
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

/// Public-key registration fields sent by a receiver inside `POST /v1/pair`.
/// Carries only the public key and a session-bound Proof-of-Possession
/// signature — never a private key or reusable secret.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct ClientPairingRegistration<'a> {
    pub client_device_id: &'a str,
    pub client_public_key: &'a str,
    pub key_proof: &'a str,
}

impl fmt::Debug for ClientPairingRegistration<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ClientPairingRegistration")
            .field("client_device_id", &self.client_device_id)
            .field("client_public_key", &self.client_public_key)
            .field("key_proof", &"[REDACTED]")
            .finish()
    }
}

/// Non-secret pairing metadata returned on successful PAKE-authenticated
/// pairing (`POST /v1/pair`). Contains zero private keys or reusable secrets.
#[derive(Clone, PartialEq, Eq)]
pub struct IssuedPairing {
    pub source_id: String,
    pub pairing_id: String,
    /// RFC 9382 SPAKE2 server confirmation tag (`confirmB`) proving the source
    /// also possesses the 6-digit pairing code and bound the same public key.
    pub server_confirm: Option<String>,
}

impl fmt::Debug for IssuedPairing {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("IssuedPairing")
            .field("source_id", &self.source_id)
            .field("pairing_id", &self.pairing_id)
            .field(
                "server_confirm",
                &self.server_confirm.as_ref().map(|_| "[REDACTED]"),
            )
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

fn pair_pop_message(
    source_id: &str,
    client_device_id: &str,
    challenge: &str,
    public_key_b64: &str,
) -> String {
    format!(
        "{PAIR_POP_DOMAIN_SEPARATOR}\n{source_id}\n{client_device_id}\n{challenge}\n{public_key_b64}"
    )
}

fn reconnect_message(
    source_id: &str,
    pairing_id: &str,
    client_device_id: &str,
    challenge: &str,
) -> String {
    format!(
        "{RECONNECT_DOMAIN_SEPARATOR}\n{source_id}\n{pairing_id}\n{client_device_id}\n{challenge}"
    )
}

fn decode_verifying_key(public_key_b64: &str) -> Option<VerifyingKey> {
    let raw = URL_SAFE_NO_PAD.decode(public_key_b64).ok()?;
    let bytes: [u8; VERIFYING_KEY_BYTES] = raw.try_into().ok()?;
    VerifyingKey::from_bytes(&bytes).ok()
}

fn decode_signature(signature_b64: &str) -> Option<Signature> {
    let raw = URL_SAFE_NO_PAD.decode(signature_b64).ok()?;
    let bytes: [u8; SIGNATURE_BYTES] = raw.try_into().ok()?;
    Some(Signature::from_bytes(&bytes))
}

/// Verifies a receiver's Ed25519 Proof-of-Possession signature during
/// `POST /v1/pair` using strict Ed25519 verification.
pub fn verify_pair_proof(
    public_key_b64: &str,
    source_id: &str,
    client_device_id: &str,
    challenge: &str,
    candidate_proof: &str,
) -> bool {
    let Some(verifying_key) = decode_verifying_key(public_key_b64) else {
        return false;
    };
    let Some(signature) = decode_signature(candidate_proof) else {
        return false;
    };
    let message = pair_pop_message(source_id, client_device_id, challenge, public_key_b64);
    verifying_key
        .verify_strict(message.as_bytes(), &signature)
        .is_ok()
}

/// Verifies a receiver's Ed25519 reconnect signature over a fresh per-session
/// challenge using strict Ed25519 verification.
pub fn verify_reconnect_proof(
    public_key_b64: &str,
    source_id: &str,
    pairing_id: &str,
    client_device_id: &str,
    challenge: &str,
    candidate_proof: &str,
) -> bool {
    let Some(verifying_key) = decode_verifying_key(public_key_b64) else {
        return false;
    };
    let Some(signature) = decode_signature(candidate_proof) else {
        return false;
    };
    let message = reconnect_message(source_id, pairing_id, client_device_id, challenge);
    verifying_key
        .verify_strict(message.as_bytes(), &signature)
        .is_ok()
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
/// source-side trusted device public-key records (`#244`).
pub trait TrustedPairingStore: Send + Sync {
    fn source_id(&self) -> LanResult<String>;

    fn record_code_pairing(
        &self,
        registration: ClientPairingRegistration<'_>,
        challenge: &str,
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
        registration: ClientPairingRegistration<'_>,
        challenge: &str,
        peer_ip: Ipv4Addr,
    ) -> LanResult<IssuedPairing> {
        if !is_valid_opaque_id(registration.client_device_id) {
            return Err(LanError::AuthInvalid);
        }

        let now_ms = self.clock.now_ms();
        let peer_ip_str = peer_ip.to_string();

        let mut db = self.lock_db();
        let source_id = db.get_or_create_lan_device_id()?;
        if !verify_pair_proof(
            registration.client_public_key,
            &source_id,
            registration.client_device_id,
            challenge,
            registration.key_proof,
        ) {
            return Err(LanError::AuthInvalid);
        }

        let pairing_id = generate_opaque_id()?;
        db.upsert_lan_trusted_receiver(
            &pairing_id,
            registration.client_device_id,
            registration.client_public_key,
            self.default_retention_days,
            &peer_ip_str,
            now_ms,
        )?;
        Ok(IssuedPairing {
            source_id,
            pairing_id,
            server_confirm: None,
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
            &record.public_key_b64,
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

    #[test]
    fn ed25519_pair_and_reconnect_proofs_bind_all_fields_and_redact_private_key() {
        let key = DeviceSigningKey::generate().expect("generate key");
        let private_b64 = key.to_private_key_b64();
        let public_b64 = key.public_key_b64();
        assert_ne!(private_b64, public_b64);
        assert!(!format!("{key:?}").contains(&private_b64));

        // Round-trip private key from persisted base64url seed.
        let reloaded =
            DeviceSigningKey::from_private_key_b64(&private_b64).expect("reload signing key");
        assert_eq!(reloaded.public_key_b64(), public_b64);

        let challenge = ReconnectChallenge::generate().expect("challenge");
        assert!(!format!("{challenge:?}").contains(challenge.expose()));

        // Pair Proof-of-Possession verifies strictly and rejects tampering.
        let pair_proof = key.sign_pair_proof("source-1", "device-1", challenge.expose());
        assert!(verify_pair_proof(
            &public_b64,
            "source-1",
            "device-1",
            challenge.expose(),
            &pair_proof,
        ));
        assert!(!verify_pair_proof(
            &public_b64,
            "source-2",
            "device-1",
            challenge.expose(),
            &pair_proof,
        ));
        assert!(!verify_pair_proof(
            &public_b64,
            "source-1",
            "device-1",
            "other-challenge",
            &pair_proof,
        ));

        // Reconnect proof verifies strictly and rejects cross-domain reuse or wrong key.
        let reconnect_proof =
            reloaded.sign_reconnect_proof("source-1", "pair-1", "device-1", challenge.expose());
        assert!(verify_reconnect_proof(
            &public_b64,
            "source-1",
            "pair-1",
            "device-1",
            challenge.expose(),
            &reconnect_proof,
        ));
        assert!(!verify_reconnect_proof(
            &public_b64,
            "source-1",
            "pair-1",
            "device-1",
            challenge.expose(),
            &pair_proof,
        ));

        let other_key = DeviceSigningKey::generate().expect("other key");
        let forged_proof =
            other_key.sign_reconnect_proof("source-1", "pair-1", "device-1", challenge.expose());
        assert!(!verify_reconnect_proof(
            &public_b64,
            "source-1",
            "pair-1",
            "device-1",
            challenge.expose(),
            &forged_proof,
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
