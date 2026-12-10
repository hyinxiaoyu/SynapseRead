//! RFC 9382 SPAKE2 (`edwards25519` + `SHA-256` + `HKDF-SHA256` + `HMAC-SHA256`)
//! password-authenticated key exchange protecting initial device public-key
//! registration during LAN pairing (ADR 0008, `#244`).
//!
//! Security properties:
//! - Both parties derive a shared password scalar `w` from the 6-digit pairing
//!   code and `source_id`, never transmitting the code in plaintext.
//! - Uses the official RFC 9382 Section 4 `edwards25519` rigid points `M` and
//!   `N`, cofactor clearing (`h = 8`), canonical point decoding, and small-order
//!   rejection.
//! - Binds `(challenge, client_public_key, key_proof)` into the RFC 9382
//!   `AAD` input of `HKDF-SHA256(Ka, "ConfirmationKeys" || AAD)`, so an active
//!   on-path attacker (`S-3`) cannot substitute `client_public_key` without
//!   knowing the 6-digit code, and cannot run an offline dictionary attack.
//! - The server never emits `confirmB` until after verifying `confirmA`, and
//!   every failed confirmation burns one of the session's 5 online attempts
//!   (`OD-5`, `S-4`).

use std::fmt;

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use curve25519_dalek::constants::ED25519_BASEPOINT_POINT;
use curve25519_dalek::edwards::{CompressedEdwardsY, EdwardsPoint};
use curve25519_dalek::scalar::Scalar;
use curve25519_dalek::traits::IsIdentity as _;
use sha2::{Digest as _, Sha256, Sha512};
use zeroize::Zeroize as _;

use crate::error::{LanError, LanResult};
use crate::pairing::is_valid_opaque_id;

const POINT_BYTES: usize = 32;
const MAC_BYTES: usize = 32;
const HMAC_BLOCK_BYTES: usize = 64;
const PASSWORD_DOMAIN_SEPARATOR: &[u8] = b"synapseread-lan-spake2-w-v1";
const CONFIRMATION_KEYS_LABEL: &[u8] = b"ConfirmationKeys";
const PAIR_AAD_DOMAIN_SEPARATOR: &[u8] = b"synapseread-lan-pair-v1";

/// RFC 9382 Section 4 `M` constant for `edwards25519`
/// (`d048032c6ea0b6d697ddc2e86bda85a33adac920f1bf18e1b0c6d166a5cecdaf`).
const SPAKE2_M_BYTES: [u8; POINT_BYTES] = [
    0xd0, 0x48, 0x03, 0x2c, 0x6e, 0xa0, 0xb6, 0xd6, 0x97, 0xdd, 0xc2, 0xe8, 0x6b, 0xda, 0x85, 0xa3,
    0x3a, 0xda, 0xc9, 0x20, 0xf1, 0xbf, 0x18, 0xe1, 0xb0, 0xc6, 0xd1, 0x66, 0xa5, 0xce, 0xcd, 0xaf,
];

/// RFC 9382 Section 4 `N` constant for `edwards25519`
/// (`d3bfb518f44f3430f29d0c92af503865a1ed3281dc69b35dd868ba85f886c4ab`).
const SPAKE2_N_BYTES: [u8; POINT_BYTES] = [
    0xd3, 0xbf, 0xb5, 0x18, 0xf4, 0x4f, 0x34, 0x30, 0xf2, 0x9d, 0x0c, 0x92, 0xaf, 0x50, 0x38, 0x65,
    0xa1, 0xed, 0x32, 0x81, 0xdc, 0x69, 0xb3, 0x5d, 0xd8, 0x68, 0xba, 0x85, 0xf8, 0x86, 0xc4, 0xab,
];

/// Password scalar `w` derived from `(source_id, 6-digit pairing code)`.
/// Stores `w_be_bytes` in fixed-length 32-byte big-endian form per RFC 9382
/// Section 3.3. Zeroized on drop with redacting `Debug` implementation (`S-13`).
pub struct Spake2PasswordScalar {
    scalar: Scalar,
    w_be_bytes: [u8; 32],
}

impl Spake2PasswordScalar {
    /// Derives `w` from `(source_id, code)` using SHA-512 reduced modulo the
    /// `edwards25519` prime subgroup order.
    pub fn derive(source_id: &str, code: &str) -> LanResult<Self> {
        if !is_valid_opaque_id(source_id) {
            return Err(LanError::AuthInvalid);
        }
        let mut hasher = Sha512::new();
        hasher.update(PASSWORD_DOMAIN_SEPARATOR);
        hasher.update((source_id.len() as u64).to_le_bytes());
        hasher.update(source_id.as_bytes());
        hasher.update((code.len() as u64).to_le_bytes());
        hasher.update(code.as_bytes());
        let mut wide: [u8; 64] = hasher.finalize().into();
        let scalar = Scalar::from_bytes_mod_order_wide(&wide);
        wide.zeroize();
        // RFC 9382 Section 3.3 encodes `w` as a fixed-length big-endian integer
        // of ceil(log2(p)/8) = 32 bytes; `Scalar::to_bytes()` is little-endian.
        let mut w_be_bytes = scalar.to_bytes();
        w_be_bytes.reverse();
        Ok(Self { scalar, w_be_bytes })
    }
}

impl Drop for Spake2PasswordScalar {
    fn drop(&mut self) {
        self.scalar.zeroize();
        self.w_be_bytes.zeroize();
    }
}

impl fmt::Debug for Spake2PasswordScalar {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Spake2PasswordScalar([REDACTED])")
    }
}

/// Client-side SPAKE2 confirmation tags produced in Round 2.
pub struct Spake2ClientConfirmation {
    confirm_a_b64: String,
    expected_confirm_b: [u8; MAC_BYTES],
}

impl Spake2ClientConfirmation {
    pub fn confirm_a(&self) -> &str {
        &self.confirm_a_b64
    }

    /// Constant-time verification of the server's `serverConfirm` (`confirmB`)
    /// returned in `POST /v1/pair`.
    pub fn verify_server_confirm(&self, candidate_b64: &str) -> bool {
        let Ok(raw) = URL_SAFE_NO_PAD.decode(candidate_b64) else {
            return false;
        };
        if raw.len() != MAC_BYTES {
            return false;
        }
        constant_time_eq_slice(&self.expected_confirm_b, &raw)
    }
}

impl Drop for Spake2ClientConfirmation {
    fn drop(&mut self) {
        self.confirm_a_b64.zeroize();
        self.expected_confirm_b.zeroize();
    }
}

impl fmt::Debug for Spake2ClientConfirmation {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Spake2ClientConfirmation([REDACTED])")
    }
}

/// Ephemeral client-side SPAKE2 state held between `POST /v1/pair/start` and
/// `POST /v1/pair`. Zeroized on drop.
pub struct Spake2ClientState {
    source_id: String,
    client_device_id: String,
    password: Spake2PasswordScalar,
    ephemeral_x: Scalar,
    p_a_bytes: [u8; POINT_BYTES],
}

impl Spake2ClientState {
    /// Executes SPAKE2 Round 1 (Party A / receiver): computes `pA = x*G + w*M`
    /// and returns `(state, base64url(pA))`.
    pub fn start(source_id: &str, client_device_id: &str, code: &str) -> LanResult<(Self, String)> {
        let ephemeral_x = generate_nonzero_scalar()?;
        Self::start_with_scalar(source_id, client_device_id, code, ephemeral_x)
    }

    fn start_with_scalar(
        source_id: &str,
        client_device_id: &str,
        code: &str,
        ephemeral_x: Scalar,
    ) -> LanResult<(Self, String)> {
        if !is_valid_opaque_id(source_id) || !is_valid_opaque_id(client_device_id) {
            return Err(LanError::AuthInvalid);
        }
        let password = Spake2PasswordScalar::derive(source_id, code)?;
        let m_point = spake2_m_point()?;
        let p_a_point = ED25519_BASEPOINT_POINT * ephemeral_x + m_point * password.scalar;
        let p_a_bytes = p_a_point.compress().to_bytes();
        let client_share = URL_SAFE_NO_PAD.encode(p_a_bytes);
        Ok((
            Self {
                source_id: source_id.to_owned(),
                client_device_id: client_device_id.to_owned(),
                password,
                ephemeral_x,
                p_a_bytes,
            },
            client_share,
        ))
    }

    /// Executes SPAKE2 Round 2 (Party A / receiver): computes
    /// `K = h * x * (pB - w*N)`, binds `(challenge, client_public_key, key_proof)`
    /// into the RFC 9382 confirmation-key `AAD`, and produces `confirmA` plus
    /// the expected `confirmB`.
    pub fn finish(
        self,
        server_share_b64: &str,
        challenge: &str,
        client_public_key: &str,
        key_proof: &str,
    ) -> LanResult<Spake2ClientConfirmation> {
        let (p_b_point, p_b_bytes) = decode_spake2_point(server_share_b64)?;
        let n_point = spake2_n_point()?;
        let shared =
            ((p_b_point - n_point * self.password.scalar) * self.ephemeral_x).mul_by_cofactor();
        if shared.is_identity() {
            return Err(LanError::AuthInvalid);
        }
        let mut k_bytes = shared.compress().to_bytes();
        let mut tt = build_transcript(
            self.client_device_id.as_bytes(),
            self.source_id.as_bytes(),
            &self.p_a_bytes,
            &p_b_bytes,
            &k_bytes,
            &self.password.w_be_bytes,
        );
        k_bytes.zeroize();

        let mut ka = derive_ka(&tt);
        let (mut kc_a, mut kc_b) =
            derive_confirmation_keys(&ka, challenge, client_public_key, key_proof);
        ka.zeroize();

        let mut confirm_a = hmac_sha256(&kc_a, &tt);
        let expected_confirm_b = hmac_sha256(&kc_b, &tt);
        kc_a.zeroize();
        kc_b.zeroize();
        tt.zeroize();

        let confirm_a_b64 = URL_SAFE_NO_PAD.encode(confirm_a);
        confirm_a.zeroize();

        Ok(Spake2ClientConfirmation {
            confirm_a_b64,
            expected_confirm_b,
        })
    }
}

impl Drop for Spake2ClientState {
    fn drop(&mut self) {
        self.ephemeral_x.zeroize();
        self.p_a_bytes.zeroize();
    }
}

impl fmt::Debug for Spake2ClientState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Spake2ClientState")
            .field("source_id", &self.source_id)
            .field("client_device_id", &self.client_device_id)
            .field("state", &"[REDACTED]")
            .finish()
    }
}

/// Ephemeral server-side SPAKE2 pending state retained briefly between
/// `POST /v1/pair/start` and `POST /v1/pair`. Zeroized on drop.
pub struct Spake2ServerPending {
    ka: [u8; 16],
    tt: Vec<u8>,
}

impl Spake2ServerPending {
    /// Executes SPAKE2 Round 1 (Party B / source): validates `pA`, computes
    /// `pB = y*G + w*N` and `K = h * y * (pA - w*M)`, derives `Ka`, drops `y`
    /// and `K` immediately, and returns `(pending, base64url(pB))`.
    pub fn start(
        source_id: &str,
        client_device_id: &str,
        password: &Spake2PasswordScalar,
        client_share_b64: &str,
    ) -> LanResult<(Self, String)> {
        let ephemeral_y = generate_nonzero_scalar()?;
        Self::start_with_scalar(
            source_id,
            client_device_id,
            password,
            client_share_b64,
            ephemeral_y,
        )
    }

    fn start_with_scalar(
        source_id: &str,
        client_device_id: &str,
        password: &Spake2PasswordScalar,
        client_share_b64: &str,
        mut ephemeral_y: Scalar,
    ) -> LanResult<(Self, String)> {
        if !is_valid_opaque_id(source_id) || !is_valid_opaque_id(client_device_id) {
            ephemeral_y.zeroize();
            return Err(LanError::AuthInvalid);
        }
        let (p_a_point, p_a_bytes) = match decode_spake2_point(client_share_b64) {
            Ok(decoded) => decoded,
            Err(err) => {
                ephemeral_y.zeroize();
                return Err(err);
            }
        };
        let m_point = spake2_m_point()?;
        let n_point = spake2_n_point()?;

        let p_b_point = ED25519_BASEPOINT_POINT * ephemeral_y + n_point * password.scalar;
        let p_b_bytes = p_b_point.compress().to_bytes();

        let shared = ((p_a_point - m_point * password.scalar) * ephemeral_y).mul_by_cofactor();
        ephemeral_y.zeroize();
        if shared.is_identity() {
            return Err(LanError::AuthInvalid);
        }

        let mut k_bytes = shared.compress().to_bytes();
        let tt = build_transcript(
            client_device_id.as_bytes(),
            source_id.as_bytes(),
            &p_a_bytes,
            &p_b_bytes,
            &k_bytes,
            &password.w_be_bytes,
        );
        k_bytes.zeroize();

        let ka = derive_ka(&tt);
        let server_share = URL_SAFE_NO_PAD.encode(p_b_bytes);
        Ok((Self { ka, tt }, server_share))
    }

    /// Executes SPAKE2 Round 2 verification (Party B / source): verifies
    /// `confirmA` bound to `(challenge, client_public_key, key_proof)` in
    /// constant time, and returns `Some(base64url(confirmB))` on success.
    pub fn verify_client_and_confirm(
        self,
        challenge: &str,
        client_public_key: &str,
        key_proof: &str,
        candidate_confirm_a_b64: &str,
    ) -> Option<String> {
        let candidate_raw = URL_SAFE_NO_PAD.decode(candidate_confirm_a_b64).ok()?;
        if candidate_raw.len() != MAC_BYTES {
            return None;
        }
        let (mut kc_a, mut kc_b) =
            derive_confirmation_keys(&self.ka, challenge, client_public_key, key_proof);
        let mut expected_confirm_a = hmac_sha256(&kc_a, &self.tt);
        let matched = constant_time_eq_slice(&expected_confirm_a, &candidate_raw);
        expected_confirm_a.zeroize();
        kc_a.zeroize();

        if !matched {
            kc_b.zeroize();
            return None;
        }

        let mut confirm_b = hmac_sha256(&kc_b, &self.tt);
        kc_b.zeroize();
        let confirm_b_b64 = URL_SAFE_NO_PAD.encode(confirm_b);
        confirm_b.zeroize();
        Some(confirm_b_b64)
    }
}

impl Drop for Spake2ServerPending {
    fn drop(&mut self) {
        self.ka.zeroize();
        self.tt.zeroize();
    }
}

impl fmt::Debug for Spake2ServerPending {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Spake2ServerPending([REDACTED])")
    }
}

fn spake2_m_point() -> LanResult<EdwardsPoint> {
    CompressedEdwardsY(SPAKE2_M_BYTES)
        .decompress()
        .ok_or_else(|| LanError::BindFailed("invalid RFC 9382 SPAKE2 M point".into()))
}

fn spake2_n_point() -> LanResult<EdwardsPoint> {
    CompressedEdwardsY(SPAKE2_N_BYTES)
        .decompress()
        .ok_or_else(|| LanError::BindFailed("invalid RFC 9382 SPAKE2 N point".into()))
}

fn generate_nonzero_scalar() -> LanResult<Scalar> {
    let mut wide = [0u8; 64];
    for _ in 0..8 {
        getrandom::fill(&mut wide).map_err(|err| {
            LanError::BindFailed(format!("failed to generate SPAKE2 scalar entropy: {err}"))
        })?;
        let scalar = Scalar::from_bytes_mod_order_wide(&wide);
        wide.zeroize();
        if scalar != Scalar::ZERO {
            return Ok(scalar);
        }
    }
    Err(LanError::BindFailed(
        "failed to sample non-zero SPAKE2 scalar".into(),
    ))
}

fn decode_spake2_point(encoded: &str) -> LanResult<(EdwardsPoint, [u8; POINT_BYTES])> {
    let raw = URL_SAFE_NO_PAD
        .decode(encoded)
        .map_err(|_| LanError::AuthInvalid)?;
    let bytes: [u8; POINT_BYTES] = raw.try_into().map_err(|_| LanError::AuthInvalid)?;
    let point = CompressedEdwardsY(bytes)
        .decompress()
        .ok_or(LanError::AuthInvalid)?;
    // Enforce canonical encoding and reject identity / small-order torsion points.
    if point.compress().to_bytes() != bytes || point.is_small_order() {
        return Err(LanError::AuthInvalid);
    }
    Ok((point, bytes))
}

/// RFC 9382 Section 3.3 transcript encoding:
/// `len(A) || A || len(B) || B || len(pA) || pA || len(pB) || pB || len(K) || K || len(w) || w`
/// where each `len(x)` is an 8-byte little-endian unsigned integer.
fn build_transcript(
    id_a: &[u8],
    id_b: &[u8],
    p_a: &[u8; POINT_BYTES],
    p_b: &[u8; POINT_BYTES],
    k: &[u8; POINT_BYTES],
    w: &[u8; 32],
) -> Vec<u8> {
    let capacity = 6 * 8 + id_a.len() + id_b.len() + 4 * POINT_BYTES;
    let mut tt = Vec::with_capacity(capacity);
    for slice in [id_a, id_b, p_a, p_b, k, w] {
        tt.extend_from_slice(&(slice.len() as u64).to_le_bytes());
        tt.extend_from_slice(slice);
    }
    tt
}

/// RFC 9382 Section 4: `Ke || Ka = SHA-256(TT)` where `Ka` is the second half
/// (16 bytes for SHA-256).
fn derive_ka(tt: &[u8]) -> [u8; 16] {
    let mut digest: [u8; 32] = Sha256::digest(tt).into();
    let mut ka = [0u8; 16];
    ka.copy_from_slice(&digest[16..32]);
    digest.zeroize();
    ka
}

/// RFC 9382 Section 4: `KcA || KcB = HKDF-SHA256(salt=nil, IKM=Ka, info="ConfirmationKeys" || AAD, L=32)`
/// split into two 16-byte confirmation keys (`|KcA| = |KcB| = HashLen / 2 = 16`),
/// with `AAD` binding `(challenge, client_public_key, key_proof)` to the PAKE exchange.
fn derive_confirmation_keys(
    ka: &[u8; 16],
    challenge: &str,
    client_public_key: &str,
    key_proof: &str,
) -> ([u8; 16], [u8; 16]) {
    let mut info = Vec::with_capacity(
        CONFIRMATION_KEYS_LABEL.len()
            + PAIR_AAD_DOMAIN_SEPARATOR.len()
            + 24
            + challenge.len()
            + client_public_key.len()
            + key_proof.len(),
    );
    info.extend_from_slice(CONFIRMATION_KEYS_LABEL);
    info.extend_from_slice(PAIR_AAD_DOMAIN_SEPARATOR);
    for field in [
        challenge.as_bytes(),
        client_public_key.as_bytes(),
        key_proof.as_bytes(),
    ] {
        info.extend_from_slice(&(field.len() as u64).to_le_bytes());
        info.extend_from_slice(field);
    }
    let mut prk = hkdf_sha256_extract(&[], ka);
    let mut okm = hkdf_sha256_expand_32(&prk, &info);
    let mut kc_a = [0u8; 16];
    let mut kc_b = [0u8; 16];
    kc_a.copy_from_slice(&okm[..16]);
    kc_b.copy_from_slice(&okm[16..32]);
    okm.zeroize();
    prk.zeroize();
    info.zeroize();
    (kc_a, kc_b)
}

/// RFC 2104 HMAC-SHA256.
fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; MAC_BYTES] {
    let mut key_block = [0u8; HMAC_BLOCK_BYTES];
    if key.len() > HMAC_BLOCK_BYTES {
        let hashed: [u8; 32] = Sha256::digest(key).into();
        key_block[..32].copy_from_slice(&hashed);
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }

    let mut ipad = [0x36u8; HMAC_BLOCK_BYTES];
    let mut opad = [0x5cu8; HMAC_BLOCK_BYTES];
    for i in 0..HMAC_BLOCK_BYTES {
        ipad[i] ^= key_block[i];
        opad[i] ^= key_block[i];
    }

    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(data);
    let mut inner_hash: [u8; 32] = inner.finalize().into();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_hash);
    let result: [u8; 32] = outer.finalize().into();

    key_block.zeroize();
    ipad.zeroize();
    opad.zeroize();
    inner_hash.zeroize();
    result
}

/// RFC 5869 HKDF-Extract with SHA-256.
fn hkdf_sha256_extract(salt: &[u8], ikm: &[u8]) -> [u8; 32] {
    let zero_salt = [0u8; 32];
    let effective_salt = if salt.is_empty() {
        &zero_salt[..]
    } else {
        salt
    };
    hmac_sha256(effective_salt, ikm)
}

/// RFC 5869 HKDF-Expand with SHA-256 producing 32 bytes (`T(1)`).
fn hkdf_sha256_expand_32(prk: &[u8; 32], info: &[u8]) -> [u8; 32] {
    let mut t1_input = Vec::with_capacity(info.len() + 1);
    t1_input.extend_from_slice(info);
    t1_input.push(1);
    let t1 = hmac_sha256(prk, &t1_input);
    t1_input.zeroize();
    t1
}

/// RFC 5869 HKDF-Expand with SHA-256 producing 64 bytes (`T(1) || T(2)`).
#[cfg(test)]
fn hkdf_sha256_expand_64(prk: &[u8; 32], info: &[u8]) -> ([u8; 32], [u8; 32]) {
    let t1 = hkdf_sha256_expand_32(prk, info);
    let mut t2_input = Vec::with_capacity(32 + info.len() + 1);
    t2_input.extend_from_slice(&t1);
    t2_input.extend_from_slice(info);
    t2_input.push(2);
    let t2 = hmac_sha256(prk, &t2_input);
    t2_input.zeroize();
    (t1, t2)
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

#[cfg(test)]
mod tests {
    use curve25519_dalek::traits::Identity as _;

    use super::*;
    use crate::pairing::DeviceSigningKey;

    fn hex_encode(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    #[test]
    fn rfc9382_m_and_n_points_are_valid_prime_order_elements() {
        let m = spake2_m_point().unwrap();
        let n = spake2_n_point().unwrap();
        assert!(!m.is_small_order());
        assert!(m.is_torsion_free());
        assert!(!n.is_small_order());
        assert!(n.is_torsion_free());
        assert_ne!(m, n);
    }

    #[test]
    fn rfc4231_hmac_sha256_test_vectors() {
        // RFC 4231 Test Case 2: Key = "Jefe", Data = "what do ya want for nothing?"
        let mac = hmac_sha256(b"Jefe", b"what do ya want for nothing?");
        assert_eq!(
            hex_encode(&mac),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
        // RFC 4231 Test Case 6: Key longer than 64-byte block size (131 bytes of 0xaa).
        let long_key = [0xaau8; 131];
        let mac_long = hmac_sha256(
            &long_key,
            b"Test Using Larger Than Block-Size Key - Hash Key First",
        );
        assert_eq!(
            hex_encode(&mac_long),
            "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54"
        );
    }

    #[test]
    fn rfc5869_hkdf_sha256_test_vector() {
        // RFC 5869 Test Case 1 (first 42 bytes checked against T(1) || T(2)[..10]).
        let ikm = [0x0bu8; 22];
        let salt = [
            0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c,
        ];
        let info = [0xf0, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9];
        let prk = hkdf_sha256_extract(&salt, &ikm);
        assert_eq!(
            hex_encode(&prk),
            "077709362c2e32df0ddc3f0dc47bba6390b6c73bb50f9c3122ec844ad7c2b3e5"
        );
        let (t1, t2) = hkdf_sha256_expand_64(&prk, &info);
        let mut okm42 = [0u8; 42];
        okm42[..32].copy_from_slice(&t1);
        okm42[32..42].copy_from_slice(&t2[..10]);
        assert_eq!(
            hex_encode(&okm42),
            "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865"
        );
    }

    #[test]
    fn rfc9382_edwards25519_independent_known_answer_vector() {
        // Independently generated with pure integer edwards25519 + Python hashlib/hmac
        // per RFC 9382 Section 3.3 (big-endian fixed-length 32-byte `w`) and Section 4
        // (`HKDF-SHA256` L=32 split into 16-byte `KcA` and 16-byte `KcB`).
        let source_id = "src-kat-0001";
        let client_id = "recv-kat-0002";
        let code = "482910";
        let challenge = "kat-session-challenge-0003";
        let client_pubkey = "kat-ed25519-public-key-b64";
        let key_proof = "kat-ed25519-key-proof-b64";

        let pw = Spake2PasswordScalar::derive(source_id, code).unwrap();
        assert_eq!(
            hex_encode(&pw.w_be_bytes),
            "022b8a9796fb04b19fd9f357be196b97b1f1433dbe2abb03e38de2b78abe9913"
        );

        let x_bytes: [u8; 32] = std::array::from_fn(|i| (i + 1) as u8);
        let y_bytes: [u8; 32] = std::array::from_fn(|i| (i + 33) as u8);
        let x = Scalar::from_bytes_mod_order(x_bytes);
        let y = Scalar::from_bytes_mod_order(y_bytes);

        let (client_state, client_share) =
            Spake2ClientState::start_with_scalar(source_id, client_id, code, x).unwrap();
        assert_eq!(
            hex_encode(&URL_SAFE_NO_PAD.decode(&client_share).unwrap()),
            "8a612eb88aa0b55eeeca28bbafbcf17391e7e52340a90993dddc1f18c8e52ed5"
        );

        let (server_pending, server_share) =
            Spake2ServerPending::start_with_scalar(source_id, client_id, &pw, &client_share, y)
                .unwrap();
        assert_eq!(
            hex_encode(&URL_SAFE_NO_PAD.decode(&server_share).unwrap()),
            "dc8e33a0e2ee7e34c8d0f09663db8ac01bb7783f3ab19d8c46d4f1d07b5b0ca2"
        );

        // Verify transcript hash (`SHA-256(TT)`), `Ka`, and confirmation keys (`KcA`, `KcB`).
        let tt_digest: [u8; 32] = Sha256::digest(&server_pending.tt).into();
        assert_eq!(
            hex_encode(&tt_digest),
            "0c6224ef2fe11ac2e59879fec42b4d1e355c8f0ed7594c8a4dfaf427a3dcd7d5"
        );
        assert_eq!(
            hex_encode(&server_pending.ka),
            "355c8f0ed7594c8a4dfaf427a3dcd7d5"
        );
        let (kc_a, kc_b) =
            derive_confirmation_keys(&server_pending.ka, challenge, client_pubkey, key_proof);
        assert_eq!(hex_encode(&kc_a), "f1a6ddb1c7cda454c1da981bbf41d57d");
        assert_eq!(hex_encode(&kc_b), "15e608acc02041a0f7f5a952e2af32c6");

        // Verify bidirectional confirmation tags (`confirmA` and `confirmB`).
        let client_conf = client_state
            .finish(&server_share, challenge, client_pubkey, key_proof)
            .unwrap();
        assert_eq!(
            client_conf.confirm_a(),
            "2eIori2Jbt-Vf2mSxTOG0NZ-IUsMUni2SRdWbBYEfAg"
        );
        assert_eq!(
            hex_encode(&URL_SAFE_NO_PAD.decode(client_conf.confirm_a()).unwrap()),
            "d9e228ae2d896edf957f6992c53386d0d67e214b0c5278b64917566c16047c08"
        );

        let server_confirm = server_pending
            .verify_client_and_confirm(challenge, client_pubkey, key_proof, client_conf.confirm_a())
            .expect("KAT confirmA must verify");
        assert_eq!(
            server_confirm,
            "i_NH8PWgtEDFvaJxjKEEnPf3ChmBVL0iJWVBGs1ydOU"
        );
        assert_eq!(
            hex_encode(&URL_SAFE_NO_PAD.decode(&server_confirm).unwrap()),
            "8bf347f0f5a0b440c5bda2718ca1049cf7f70a198154bd222565411acd7274e5"
        );
        assert!(client_conf.verify_server_confirm(&server_confirm));
    }

    #[test]
    fn spake2_round_trip_binds_public_key_and_rejects_substitution_and_wrong_code() {
        let source_id = "src-1111";
        let client_id = "recv-2222";
        let code = "482910";
        let challenge = "fresh-session-challenge-nonce";
        let device_key = DeviceSigningKey::generate().unwrap();
        let pubkey = device_key.public_key_b64();
        let key_proof = device_key.sign_pair_proof(source_id, client_id, challenge);

        // Matching 6-digit code succeeds with mutual confirmation.
        let (client_state, client_share) =
            Spake2ClientState::start(source_id, client_id, code).unwrap();
        let server_pw = Spake2PasswordScalar::derive(source_id, code).unwrap();
        let (server_pending, server_share) =
            Spake2ServerPending::start(source_id, client_id, &server_pw, &client_share).unwrap();
        let client_conf = client_state
            .finish(&server_share, challenge, &pubkey, &key_proof)
            .unwrap();
        let server_confirm = server_pending
            .verify_client_and_confirm(challenge, &pubkey, &key_proof, client_conf.confirm_a())
            .expect("matching code + pubkey must verify");
        assert!(client_conf.verify_server_confirm(&server_confirm));
        assert!(!client_conf.verify_server_confirm("tampered-server-confirm"));

        // Active MITM substituting clientPublicKey + keyProof MUST fail verification.
        let attacker_key = DeviceSigningKey::generate().unwrap();
        let attacker_pubkey = attacker_key.public_key_b64();
        let attacker_proof = attacker_key.sign_pair_proof(source_id, client_id, challenge);
        let (c2, share2) = Spake2ClientState::start(source_id, client_id, code).unwrap();
        let (s2, srv_share2) =
            Spake2ServerPending::start(source_id, client_id, &server_pw, &share2).unwrap();
        let conf2 = c2
            .finish(&srv_share2, challenge, &pubkey, &key_proof)
            .unwrap();
        assert!(
            s2.verify_client_and_confirm(
                challenge,
                &attacker_pubkey,
                &attacker_proof,
                conf2.confirm_a()
            )
            .is_none(),
            "substituting clientPublicKey must invalidate PAKE confirmA"
        );

        // Wrong 6-digit code MUST fail verification.
        let (c3, share3) = Spake2ClientState::start(source_id, client_id, "000000").unwrap();
        let (s3, srv_share3) =
            Spake2ServerPending::start(source_id, client_id, &server_pw, &share3).unwrap();
        let conf3 = c3
            .finish(&srv_share3, challenge, &pubkey, &key_proof)
            .unwrap();
        assert!(
            s3.verify_client_and_confirm(challenge, &pubkey, &key_proof, conf3.confirm_a())
                .is_none(),
            "wrong 6-digit code must fail PAKE verification"
        );
    }

    #[test]
    fn spake2_rejects_identity_and_small_order_points() {
        let identity_b64 = URL_SAFE_NO_PAD.encode(EdwardsPoint::identity().compress().to_bytes());
        assert!(decode_spake2_point(&identity_b64).is_err());
        // Order-2 point on edwards25519: (0, -1) -> compressed y = p - 1.
        let mut order2 = [0xffu8; 32];
        order2[0] = 0xec;
        order2[31] = 0x7f;
        let order2_b64 = URL_SAFE_NO_PAD.encode(order2);
        assert!(decode_spake2_point(&order2_b64).is_err());
    }
}
