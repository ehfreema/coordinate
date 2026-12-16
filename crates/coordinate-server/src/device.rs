//! Device-code sign-in for the desktop client.
//!
//! The client never asks a human to copy a secret. It starts a session here,
//! shows (or opens) a short code, and the human approves it once in the
//! browser while signed in to the relay. The client then collects its peer
//! secret exactly once, over TLS, and the relay erases it from storage.
//!
//! Three endpoints: `POST /api/device/start` (the app), `POST
//! /api/device/approve` (the browser, authenticated), and `GET
//! /api/device/poll` (the app, until approved).

use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::rejection::BytesRejection;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use rand::RngCore;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::auth::{generate_peer_secret, hash_secret};
use crate::http::{client_ip, json_error, MaybeAddr, AppState};
use crate::oauth;
use crate::store::{ApproveDeviceCode, NewDeviceCode};

/// Long enough to sign in, short enough that a leaked code dies on its own.
const DEVICE_TTL_MS: i64 = 15 * 60 * 1000;
/// `start` + `poll` share this limiter: polling every 2s stays far below it.
pub const DEVICE_RATE_LIMIT_MAX: usize = 600;
pub const DEVICE_RATE_LIMIT_WINDOW_MS: u64 = 60 * 1000;

/// No 0/O/1/I/L: the code gets read off a screen and typed once at most.
const CODE_ALPHABET: &[u8] = b"ABCDEFGHJKMNPQRSTUVWXYZ23456789";

fn random_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::rngs::OsRng.fill_bytes(&mut buf);
    hex::encode(buf)
}

fn new_code() -> String {
    let mut buf = [0u8; 8];
    rand::rngs::OsRng.fill_bytes(&mut buf);
    let chars: Vec<char> = buf
        .iter()
        .map(|b| CODE_ALPHABET[*b as usize % CODE_ALPHABET.len()] as char)
        .collect();
    format!("{}-{}", chars[..4].iter().collect::<String>(), chars[4..].iter().collect::<String>())
}

/// Codes are matched case-insensitively and without the dash, so a human can
/// type `k7f2qp9x`, `K7F2-QP9X`, or paste the whole verification URL.
pub fn normalize_code(raw: &str) -> String {
    let upper: String = raw
        .trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_uppercase())
        .collect();
    if upper.len() == 8 {
        format!("{}-{}", &upper[..4], &upper[4..])
    } else {
        upper
    }
}

/// Public origin of this relay, for links the human opens in a browser.
pub(crate) fn http_origin(state: &AppState, headers: &HeaderMap) -> String {
    if let Some(url) = state.config.public_url.as_deref() {
        let url = url.trim().trim_end_matches('/');
        let lower = url.to_ascii_lowercase();
        let base = if lower.contains("://") { url.to_string() } else { format!("https://{url}") };
        return base.trim_end_matches("/link").to_string();
    }
    let secure = headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .map(|v| v.split(',').next().unwrap_or("").trim().eq_ignore_ascii_case("https"))
        .unwrap_or(false);
    let host = headers
        .get("host")
        .and_then(|v| v.to_str().ok())
        .filter(|h| h.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':' | '[' | ']')))
        .unwrap_or("localhost");
    format!("{}://{host}", if secure { "https" } else { "http" })
}

fn rate_limited(state: &AppState, headers: &HeaderMap, addr: Option<std::net::SocketAddr>) -> Option<Response> {
    let key = client_ip(&state.config, headers, addr);
    // `check_and_record` returns true when the attempt is allowed.
    if !state.device_rate_limiter.check_and_record(&key) {
        return Some(json_error(StatusCode::TOO_MANY_REQUESTS, "Too many requests, try again later"));
    }
    None
}

/// `POST /api/device/start` — begin a sign-in. Unauthenticated by design: the
/// app has no credential yet, and the code alone grants nothing.
pub async fn start(
    State(state): State<Arc<AppState>>,
    MaybeAddr(addr): MaybeAddr,
    headers: HeaderMap,
) -> Response {
    if let Some(r) = rate_limited(&state, &headers, addr) {
        return r;
    }
    let now = crate::store::now_ms();
    let _ = state.store.purge_expired_device_codes(now);
    let device_id = format!("dev_{}", random_hex(9));
    let code = new_code();
    if let Err(e) = state.store.create_device_code(&NewDeviceCode {
        device_id: &device_id,
        code: &code,
        created_at: now,
        expires_at: now + DEVICE_TTL_MS,
    }) {
        tracing::error!("create_device_code: {e}");
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error");
    }
    let base = http_origin(&state, &headers);
    (StatusCode::CREATED, Json(json!({
        "deviceId": device_id,
        "code": code,
        "verificationUrl": format!("{base}/device?code={code}"),
        "expiresIn": DEVICE_TTL_MS / 1000,
    })))
    .into_response()
}

/// `GET /api/device/poll?deviceId=…` — until approved this only reports the
/// status; once approved it returns the peer secret and erases it.
#[derive(Deserialize)]
pub struct PollQuery {
    #[serde(rename = "deviceId")]
    pub device_id: Option<String>,
}

pub async fn poll(
    State(state): State<Arc<AppState>>,
    MaybeAddr(addr): MaybeAddr,
    Query(q): Query<PollQuery>,
    headers: HeaderMap,
) -> Response {
    if let Some(r) = rate_limited(&state, &headers, addr) {
        return r;
    }
    let Some(device_id) = q.device_id.filter(|v| !v.trim().is_empty()) else {
        return json_error(StatusCode::BAD_REQUEST, "deviceId is required");
    };
    let now = crate::store::now_ms();
    let row = match state.store.claim_device_code(&device_id, now) {
        Ok(row) => row,
        Err(e) => {
            tracing::error!("claim_device_code: {e}");
            return json_error(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error");
        }
    };
    let Some(row) = row else {
        return json_error(StatusCode::NOT_FOUND, "Unknown device code");
    };
    let status = if row.expires_at <= now && row.status != "claimed" { "expired" } else { row.status.as_str() };
    match status {
        "approved" | "claimed" => {
            // `claim_device_code` returns the secret only on the transition; a
            // second poll therefore yields no secret, which is what "exactly
            // once" means.
            let (Some(peer_secret), Some(instance_id), Some(workspace_id)) = (
                row.peer_secret.clone(),
                row.instance_id.clone(),
                row.workspace_id.clone(),
            ) else {
                return Json(json!({"status": "claimed"})).into_response();
            };
            (
                StatusCode::OK,
                [("cache-control", "no-store")],
                Json(json!({
                    "status": "approved",
                    "peerSecret": peer_secret,
                    "instanceId": instance_id,
                    "workspaceId": workspace_id,
                })),
            )
                .into_response()
        }
        other => Json(json!({"status": other})).into_response(),
    }
}

/// `POST /api/device/approve` — the browser half. Requires a signed-in relay
/// session, and the workspace the app should act in is chosen here.
pub async fn approve(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    let Some(session) = oauth::current_oauth_session(&headers, &state) else {
        return json_error(StatusCode::UNAUTHORIZED, "Sign in first");
    };
    if let Err(r) = oauth::check_same_origin(&headers, &state) {
        return r;
    }
    if let Some(r) = rate_limited(&state, &headers, None) {
        return r;
    }
    let body = match crate::http::parse_json_body(body) {
        Ok(b) => b,
        Err(r) => return r,
    };
    let code = match body.get("code").and_then(Value::as_str) {
        Some(c) if !c.trim().is_empty() => normalize_code(c),
        _ => return json_error(StatusCode::BAD_REQUEST, "code is required"),
    };
    let workspace_id = match body.get("workspaceId").and_then(Value::as_str) {
        Some(w) if !w.trim().is_empty() => w.trim().to_string(),
        _ => return json_error(StatusCode::BAD_REQUEST, "workspaceId is required"),
    };
    let now = crate::store::now_ms();
    let row = match state.store.get_device_code_by_code(&code) {
        Ok(Some(row)) => row,
        Ok(None) => return json_error(StatusCode::NOT_FOUND, "That code is not valid. Check it and try again."),
        Err(e) => {
            tracing::error!("get_device_code_by_code: {e}");
            return json_error(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error");
        }
    };
    if row.expires_at <= now {
        return json_error(StatusCode::GONE, "That code has expired. Start again in the app.");
    }
    if row.status != "pending" {
        return json_error(StatusCode::CONFLICT, "That code was already used.");
    }
    let workspace = match crate::http::authorize_workspace_access(&state, &session, &workspace_id).await {
        Ok(w) => w,
        Err(r) => return r,
    };
    let instance_id = format!("inst_{}", random_hex(6));
    let peer_secret = generate_peer_secret();
    let display_name = format!("{}'s agent", session.display_name);
    if let Err(e) = state.store.issue_peer(
        &instance_id,
        &session.user_id,
        &display_name,
        &hash_secret(&peer_secret),
        &workspace.workspace_id,
    ) {
        tracing::error!("issue_peer: {e}");
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error");
    }
    match state.store.approve_device_code(ApproveDeviceCode {
        code: &code,
        user_id: &session.user_id,
        workspace_id: &workspace.workspace_id,
        instance_id: &instance_id,
        peer_secret: &peer_secret,
        now,
    }) {
        Ok(true) => {}
        Ok(false) => {
            // Another tab approved it first; the peer we just minted is unused.
            let _ = state.store.revoke_peer(&instance_id);
            return json_error(StatusCode::CONFLICT, "That code was already used.");
        }
        Err(e) => {
            tracing::error!("approve_device_code: {e}");
            let _ = state.store.revoke_peer(&instance_id);
            return json_error(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error");
        }
    }
    state.store.audit(
        &session.user_id,
        "device:approved",
        Some(&format!("{instance_id} in {}", workspace.workspace_id)),
    );
    (
        StatusCode::OK,
        [("cache-control", "no-store")],
        Json(json!({
            "ok": true,
            "instanceId": instance_id,
            "workspaceId": workspace.workspace_id,
            "name": workspace.name,
        })),
    )
        .into_response()
}
