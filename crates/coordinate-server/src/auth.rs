//! Peer secrets, prefixed tokens, and the failed-auth rate limiter.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use rand::rngs::OsRng;
use rand::RngCore;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

fn random_b64url(num_bytes: usize) -> String {
    let mut buf = vec![0u8; num_bytes];
    OsRng.fill_bytes(&mut buf);
    URL_SAFE_NO_PAD.encode(buf)
}

/// 32 random bytes, base64url without padding. Never stored in plaintext.
pub fn generate_peer_secret() -> String {
    random_b64url(32)
}

/// `<prefix>_<base64url(num_bytes random bytes)>`, e.g. `join_...`, `ws_...`, `inst_...`, `sess_...`.
/// A trailing `_` on `prefix` is accepted and not doubled.
pub fn generate_prefixed_token(prefix: &str, num_bytes: usize) -> String {
    let prefix = prefix.trim_end_matches('_');
    format!("{prefix}_{}", random_b64url(num_bytes))
}

/// SHA-256, lowercase hex (identical to Node's `hashPeerSecret`).
pub fn hash_secret(secret: &str) -> String {
    hex::encode(Sha256::digest(secret.as_bytes()))
}

/// Constant-time comparison of the hashes (never of the raw secrets).
pub fn verify_secret(secret: &str, expected_hash: &str) -> bool {
    let given = Sha256::digest(secret.as_bytes());
    match hex::decode(expected_hash) {
        Ok(expected) => given.as_slice().ct_eq(expected.as_slice()).into(),
        Err(_) => false,
    }
}

/// Thread-safe sliding-window limiter for failed authentication attempts.
pub struct AuthRateLimiter {
    failures: Mutex<HashMap<String, Vec<Instant>>>,
    max_attempts: usize,
    window: Duration,
    max_keys: usize,
}

/// Upper bound on distinct tracked keys; beyond it the stalest key is evicted.
const MAX_LIMITER_KEYS: usize = 10_000;

impl AuthRateLimiter {
    pub fn new(max_attempts: usize, window_ms: u64) -> Self {
        Self {
            failures: Mutex::new(HashMap::new()),
            max_attempts,
            window: Duration::from_millis(window_ms),
            max_keys: MAX_LIMITER_KEYS,
        }
    }

    /// Same limiter with a custom key cap (at least 1).
    pub fn with_max_keys(mut self, max_keys: usize) -> Self {
        self.max_keys = max_keys.max(1);
        self
    }

    /// Number of keys currently tracked.
    pub fn tracked_keys(&self) -> usize {
        self.lock().len()
    }

    /// Makes room for one new key: drops keys whose window has fully passed, then, if the map is
    /// still full, the key whose latest attempt is oldest.
    fn make_room(&self, map: &mut HashMap<String, Vec<Instant>>, key: &str, now: Instant) {
        if map.len() < self.max_keys || map.contains_key(key) {
            return;
        }
        map.retain(|_, list| list.last().is_some_and(|ts| now.saturating_duration_since(*ts) < self.window));
        if map.len() >= self.max_keys {
            let stalest = map.iter().min_by_key(|(_, list)| list.last().copied()).map(|(k, _)| k.clone());
            if let Some(k) = stalest {
                map.remove(&k);
            }
        }
    }

    fn prune(&self, map: &mut HashMap<String, Vec<Instant>>, key: &str, now: Instant) -> usize {
        let Some(list) = map.get_mut(key) else { return 0 };
        list.retain(|ts| now.saturating_duration_since(*ts) < self.window);
        let len = list.len();
        if len == 0 {
            map.remove(key);
        }
        len
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Vec<Instant>>> {
        self.failures.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn is_limited(&self, key: &str) -> bool {
        self.is_limited_at(key, Instant::now())
    }

    pub fn is_limited_at(&self, key: &str, now: Instant) -> bool {
        let mut map = self.lock();
        self.prune(&mut map, key, now) >= self.max_attempts
    }

    pub fn record_failure(&self, key: &str) {
        self.record_failure_at(key, Instant::now());
    }

    pub fn record_failure_at(&self, key: &str, now: Instant) {
        let mut map = self.lock();
        self.prune(&mut map, key, now);
        self.make_room(&mut map, key, now);
        map.entry(key.to_string()).or_default().push(now);
    }

    pub fn reset(&self, key: &str) {
        self.lock().remove(key);
    }

    /// Returns `true` if the attempt is allowed (and records it), `false` if rate-limited.
    pub fn check_and_record(&self, key: &str) -> bool {
        self.check_and_record_at(key, Instant::now())
    }

    pub fn check_and_record_at(&self, key: &str, now: Instant) -> bool {
        let mut map = self.lock();
        if self.prune(&mut map, key, now) >= self.max_attempts {
            return false;
        }
        self.make_room(&mut map, key, now);
        map.entry(key.to_string()).or_default().push(now);
        true
    }
}

impl Default for AuthRateLimiter {
    fn default() -> Self {
        Self::new(10, 60_000)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn peer_secret_shape() {
        let a = generate_peer_secret();
        let b = generate_peer_secret();
        assert_ne!(a, b);
        // 32 bytes -> 43 base64url chars, no padding.
        assert_eq!(a.len(), 43);
        assert!(a.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'));
    }

    #[test]
    fn prefixed_tokens() {
        let t = generate_prefixed_token("join", 18);
        assert!(t.starts_with("join_"));
        assert_eq!(t.len(), "join_".len() + 24);
        let ws = generate_prefixed_token("ws_", 8);
        assert!(ws.starts_with("ws_"));
        // 8 bytes -> 11 base64url chars; trailing '_' on prefix must not be doubled.
        assert_eq!(ws.len(), "ws_".len() + 11);
        assert_ne!(generate_prefixed_token("inst", 6), generate_prefixed_token("inst", 6));
    }

    #[test]
    fn hash_matches_sha256_hex() {
        // Known vector: sha256("abc")
        assert_eq!(
            hash_secret("abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(hash_secret("x").len(), 64);
    }

    #[test]
    fn verify() {
        let secret = generate_peer_secret();
        let hash = hash_secret(&secret);
        assert!(verify_secret(&secret, &hash));
        assert!(!verify_secret("nope", &hash));
        assert!(!verify_secret(&secret, "zz-not-hex"));
        assert!(!verify_secret(&secret, ""));
        assert!(!verify_secret(&secret, &hash[..32]));
    }

    #[test]
    fn rate_limiter_blocks_after_max_failures() {
        let rl = AuthRateLimiter::new(3, 60_000);
        assert!(!rl.is_limited("ip"));
        rl.record_failure("ip");
        rl.record_failure("ip");
        assert!(!rl.is_limited("ip"));
        rl.record_failure("ip");
        assert!(rl.is_limited("ip"));
        assert!(!rl.is_limited("other"));
        rl.reset("ip");
        assert!(!rl.is_limited("ip"));
    }

    #[test]
    fn rate_limiter_key_count_is_bounded() {
        let rl = AuthRateLimiter::new(2, 60_000).with_max_keys(3);
        let t0 = Instant::now();
        for (i, key) in ["a", "b", "c", "d", "e"].iter().enumerate() {
            assert!(rl.check_and_record_at(key, t0 + Duration::from_millis(i as u64)));
            assert!(rl.tracked_keys() <= 3);
        }
        assert_eq!(rl.tracked_keys(), 3);
        // The stalest keys were evicted, the newest survive and stay limited.
        let now = t0 + Duration::from_millis(10);
        assert!(rl.check_and_record_at("e", now));
        assert!(!rl.check_and_record_at("e", now));
        // Expired keys are swept before anything live is evicted.
        let later = t0 + Duration::from_secs(120);
        assert!(rl.check_and_record_at("f", later));
        assert_eq!(rl.tracked_keys(), 1);
    }

    #[test]
    fn rate_limiter_window_slides() {
        let rl = AuthRateLimiter::new(2, 1_000);
        let t0 = Instant::now();
        rl.record_failure_at("k", t0);
        rl.record_failure_at("k", t0 + Duration::from_millis(500));
        assert!(rl.is_limited_at("k", t0 + Duration::from_millis(600)));
        // The first failure ages out; one remains.
        assert!(!rl.is_limited_at("k", t0 + Duration::from_millis(1_100)));
        // Both aged out.
        assert!(!rl.is_limited_at("k", t0 + Duration::from_millis(2_000)));
    }

    #[test]
    fn check_and_record() {
        let rl = AuthRateLimiter::new(2, 60_000);
        assert!(rl.check_and_record("k"));
        assert!(rl.check_and_record("k"));
        assert!(!rl.check_and_record("k"));
        assert!(!rl.check_and_record("k"));
        assert!(rl.check_and_record("j"));
        rl.reset("k");
        assert!(rl.check_and_record("k"));
    }

    #[test]
    fn rate_limiter_is_thread_safe() {
        let rl = std::sync::Arc::new(AuthRateLimiter::new(50, 60_000));
        let handles: Vec<_> = (0..10)
            .map(|_| {
                let rl = rl.clone();
                std::thread::spawn(move || (0..10).filter(|_| rl.check_and_record("shared")).count())
            })
            .collect();
        let allowed: usize = handles.into_iter().map(|h| h.join().unwrap()).sum();
        assert_eq!(allowed, 50);
    }
}
