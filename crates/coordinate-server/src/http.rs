//! Axum router: `/health`, `/link`, `/auth/*`, and the Public Relay onboarding page + API.

use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::rejection::BytesRejection;
use axum::extract::{ConnectInfo, DefaultBodyLimit, FromRequestParts, Path, Query, State};
use axum::http::request::Parts;
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use rand::rngs::OsRng;
use rand::RngCore;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::auth::{generate_peer_secret, generate_prefixed_token, hash_secret, AuthRateLimiter};
use crate::board::BoardService;
use crate::config::ServerConfig;
use crate::github_app::{self, Access, GithubRuntime};
use crate::store::Store;
use crate::{oauth, ws};

const RELAY_HTML: &str = include_str!("../assets/relay.html");
const INSTALL_SH: &str = include_str!("../assets/install.sh");
const WINDOWS_INSTALLER: &str = include_str!("../assets/install/windows.cmd");
const LINUX_INSTALLER: &str = include_str!("../assets/install/linux.sh");
/// Path the connect card hands to `npx -y`: the client build this relay ships.
const CLIENT_TARBALL_ROUTE: &str = "/client/coordinate-agent.tgz";
const MAX_NAME_LENGTH: usize = 64;
const MAX_INVITE_CODE_LENGTH: usize = 128;
const MAX_BODY_BYTES: usize = 16 * 1024;
const RELAY_RATE_LIMIT_MAX: usize = 20;
const RELAY_RATE_LIMIT_WINDOW_MS: u64 = 10 * 60 * 1000;
const OAUTH_RATE_LIMIT_MAX: usize = 30;
const OAUTH_RATE_LIMIT_WINDOW_MS: u64 = 10 * 60 * 1000;
/// Agent secrets one signed-in user may mint per hour.
const MINT_RATE_LIMIT_MAX: usize = 20;
const MINT_RATE_LIMIT_WINDOW_MS: u64 = 60 * 60 * 1000;

const CSP: &str = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; \
connect-src 'self'; img-src 'self' data: https://avatars.githubusercontent.com https://*.googleusercontent.com; \
form-action 'self'";

/// Shared server state.
pub struct AppState {
    pub config: ServerConfig,
    pub store: Arc<Store>,
    pub board: Arc<BoardService>,
    /// Failed `/link` authentication attempts per client IP.
    pub ws_rate_limiter: AuthRateLimiter,
    /// Public Relay onboarding requests per client IP.
    pub relay_rate_limiter: AuthRateLimiter,
    /// `/auth/<id>` and `/auth/<id>/callback` requests per client IP.
    pub oauth_rate_limiter: AuthRateLimiter,
    /// `POST /api/workspaces/{id}/peers` per signed-in user.
    pub mint_rate_limiter: AuthRateLimiter,
    /// Device sign-in start/poll requests per client IP.
    pub device_rate_limiter: AuthRateLimiter,
    // Provider base URLs. Fixed at construction (never read from the environment) so only code
    // embedding the server, such as tests pointing at a mock provider, can change them.
    /// GitHub consent and token endpoints.
    pub github_web_base: String,
    /// GitHub REST API (`/user`).
    pub github_api_base: String,
    /// Google consent endpoint.
    pub google_accounts_base: String,
    /// Google token endpoint.
    pub google_token_base: String,
    /// Google OpenID Connect userinfo endpoint.
    pub google_userinfo_base: String,
    pub http_client: reqwest::Client,
    /// GitHub App mode: installation-token cache and verification bounds.
    pub github: GithubRuntime,
}

impl AppState {
    pub fn new(config: ServerConfig, store: Arc<Store>, board: Arc<BoardService>) -> Self {
        let ws_rate_limiter = AuthRateLimiter::new(config.auth_rate_limit_max, config.auth_rate_limit_window_ms);
        let http_client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(10))
            // Never follow redirects with credentials attached.
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap_or_default();
        Self {
            config,
            store,
            board,
            ws_rate_limiter,
            relay_rate_limiter: AuthRateLimiter::new(RELAY_RATE_LIMIT_MAX, RELAY_RATE_LIMIT_WINDOW_MS),
            oauth_rate_limiter: AuthRateLimiter::new(OAUTH_RATE_LIMIT_MAX, OAUTH_RATE_LIMIT_WINDOW_MS),
            mint_rate_limiter: AuthRateLimiter::new(MINT_RATE_LIMIT_MAX, MINT_RATE_LIMIT_WINDOW_MS),
            device_rate_limiter: AuthRateLimiter::new(
                crate::device::DEVICE_RATE_LIMIT_MAX,
                crate::device::DEVICE_RATE_LIMIT_WINDOW_MS,
            ),
            github_web_base: "https://github.com".to_string(),
            github_api_base: "https://api.github.com".to_string(),
            google_accounts_base: "https://accounts.google.com".to_string(),
            google_token_base: "https://oauth2.googleapis.com".to_string(),
            google_userinfo_base: "https://openidconnect.googleapis.com".to_string(),
            http_client,
            github: GithubRuntime::default(),
        }
    }
}

pub fn build_router(state: Arc<AppState>) -> Router {
    let mut router = Router::new()
        .route("/health", get(health))
        .route("/link", get(ws::ws_handler))
        .route("/auth/providers", get(oauth::providers))
        .route("/auth/me", get(oauth::me))
        .route("/auth/logout", post(oauth::logout))
        .route("/auth/{provider}", get(oauth::login))
        .route("/auth/{provider}/callback", get(oauth::callback));

    if state.config.public_relay {
        let relay = Router::new()
            .route("/", get(index))
            .route("/index.html", get(index))
            .route("/install.sh", get(install_script))
            .route(CLIENT_TARBALL_ROUTE, get(client_tarball))
            .route("/download/windows", get(windows_installer))
            .route("/download/linux", get(linux_installer))
            .route("/download/macos", get(macos_installer))
            .route("/device", get(index))
            .route("/api/device/start", post(crate::device::start))
            .route("/api/device/poll", get(crate::device::poll))
            .route("/api/device/approve", post(crate::device::approve))
            .route("/api/workspaces", post(create_workspace))
            .route("/api/workspaces/join", post(join_workspace))
            .route("/api/workspaces/{workspace_id}/peers", get(list_own_peers).post(mint_peer))
            .route("/api/workspaces/{workspace_id}/audit", get(workspace_audit))
            .route("/api/workspaces/{workspace_id}/threads", get(workspace_threads))
            .route(
                "/api/workspaces/{workspace_id}/threads/{thread_id}/timeline",
                get(workspace_thread_timeline),
            )
            .route("/api/workspaces/{workspace_id}/usage", get(workspace_usage))
            .route(
                "/api/workspaces/{workspace_id}/threads/{thread_id}/resume",
                post(resume_workspace_thread),
            )
            .route("/api/workspaces/{workspace_id}/peers/{instance_id}/revoke", post(revoke_own_peer))
            .layer(DefaultBodyLimit::max(MAX_BODY_BYTES));
        router = router.merge(relay);
    }
    router.with_state(state)
}

// ---------------------------------------------------------------- helpers

pub fn json_error(status: StatusCode, message: &str) -> Response {
    (status, Json(json!({ "error": message }))).into_response()
}

fn internal_error(context: &str, err: impl std::fmt::Display) -> Response {
    tracing::error!("{context}: {err}");
    json_error(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
}

fn first_header(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(',').next())
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

/// Socket peer address when the server was started with connect info (absent otherwise).
pub struct MaybeAddr(pub Option<SocketAddr>);

impl<S: Send + Sync> FromRequestParts<S> for MaybeAddr {
    type Rejection = Infallible;

    async fn from_request_parts(parts: &mut Parts, _state: &S) -> Result<Self, Self::Rejection> {
        Ok(MaybeAddr(parts.extensions.get::<ConnectInfo<SocketAddr>>().map(|c| c.0)))
    }
}

/// The rate-limit key of a client: the socket peer address.
///
/// With `TRUST_PROXY` the proxy's own `X-Forwarded-For` entry (the last one, which the proxy
/// appended itself) is used instead. Earlier entries are client-supplied and never trusted. An
/// entry that is not an IP address falls back to the peer address, so keys stay short and bounded.
pub fn client_ip(config: &ServerConfig, headers: &HeaderMap, addr: Option<SocketAddr>) -> String {
    let peer = addr.map(|a| a.ip().to_string()).unwrap_or_else(|| "unknown".to_string());
    if !config.trust_proxy {
        return peer;
    }
    headers
        .get_all("x-forwarded-for")
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .next_back()
        .and_then(|hop| hop.trim().parse::<std::net::IpAddr>().ok())
        .map(|ip| ip.to_string())
        .unwrap_or(peer)
}

fn derive_server_url(headers: &HeaderMap, public_url: Option<&str>) -> String {
    if let Some(url) = public_url {
        let url = url.trim();
        let lower = url.to_ascii_lowercase();
        let base = if lower.starts_with("https://") {
            format!("wss://{}", &url["https://".len()..])
        } else if lower.starts_with("http://") {
            format!("ws://{}", &url["http://".len()..])
        } else {
            url.to_string()
        };
        let base = base.trim_end_matches('/');
        return if base.ends_with("/link") { base.to_string() } else { format!("{base}/link") };
    }
    let proto = match first_header(headers, "x-forwarded-proto") {
        Some(p) if p.eq_ignore_ascii_case("https") => "wss",
        _ => "ws",
    };
    let host = first_header(headers, "host")
        .filter(|h| h.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':' | '[' | ']')))
        .unwrap_or_else(|| "localhost".to_string());
    format!("{proto}://{host}/link")
}

fn random_hex(num_bytes: usize) -> String {
    let mut buf = vec![0u8; num_bytes];
    OsRng.fill_bytes(&mut buf);
    hex::encode(buf)
}

pub(crate) fn parse_json_body(body: Result<Bytes, BytesRejection>) -> Result<Value, Response> {
    let bytes = body.map_err(|e| json_error(e.status(), "Request body too large or unreadable"))?;
    match serde_json::from_slice::<Value>(&bytes) {
        Ok(v @ Value::Object(_)) => Ok(v),
        _ => Err(json_error(StatusCode::BAD_REQUEST, "Request body must be a JSON object")),
    }
}

fn required_text(body: &Value, key: &str, label: &str, max: usize, no_control: bool) -> Result<String, Response> {
    let Some(raw) = body.get(key).and_then(Value::as_str) else {
        return Err(json_error(StatusCode::BAD_REQUEST, &format!("{label} is required")));
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(json_error(StatusCode::BAD_REQUEST, &format!("{label} is required")));
    }
    if trimmed.chars().count() > max {
        return Err(json_error(StatusCode::BAD_REQUEST, &format!("{label} must be at most {max} characters")));
    }
    if no_control && trimmed.chars().any(|c| c.is_ascii_control()) {
        return Err(json_error(StatusCode::BAD_REQUEST, &format!("{label} contains invalid characters")));
    }
    Ok(trimmed.to_string())
}

fn no_store_json(status: StatusCode, body: Value) -> Response {
    (status, [(header::CACHE_CONTROL, "no-store")], Json(body)).into_response()
}

fn rate_limited(state: &AppState, headers: &HeaderMap, addr: Option<SocketAddr>) -> Option<Response> {
    let ip = client_ip(&state.config, headers, addr);
    if state.relay_rate_limiter.check_and_record(&ip) {
        None
    } else {
        state.store.audit("relay", "relay:rate-limited", Some(&ip));
        Some(json_error(StatusCode::TOO_MANY_REQUESTS, "Too many requests, try again later"))
    }
}

/// With any OAuth provider configured, signing up or in is OAuth-only: the caller
/// must carry a valid session and pass the same-origin check.
fn require_signup_session(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<Option<crate::store::OAuthSessionRow>, Response> {
    let session = oauth::current_oauth_session(headers, state);
    if state.config.oauth_enabled() && session.is_none() {
        return Err(json_error(StatusCode::UNAUTHORIZED, "Sign in required"));
    }
    if session.is_some() {
        oauth::check_same_origin(headers, state)?;
    }
    Ok(session)
}

struct IssuedPeer {
    instance_id: String,
    peer_secret: String,
    server_url: String,
}

fn issue_peer(
    state: &AppState,
    headers: &HeaderMap,
    owner_id: &str,
    display_name: &str,
    workspace_id: &str,
) -> Result<IssuedPeer, Response> {
    let instance_id = format!("inst_{}", random_hex(6));
    let peer_secret = generate_peer_secret();
    state
        .store
        .issue_peer(&instance_id, owner_id, display_name, &hash_secret(&peer_secret), workspace_id)
        .map_err(|e| internal_error("issue_peer", e))?;
    Ok(IssuedPeer {
        instance_id,
        peer_secret,
        server_url: derive_server_url(headers, state.config.public_url.as_deref()),
    })
}

// --------------------------------------------------------------- handlers

async fn health(State(state): State<Arc<AppState>>) -> Json<Value> {
    Json(json!({
        "ok": true,
        "mode": "standalone",
        "engine": "rust",
        "publicRelay": state.config.public_relay,
        "oauthEnabled": state.config.oauth_enabled(),
    }))
}

/// Packaged client this relay serves, if any. Deploying `coordinate-agent.tgz`
/// next to the database makes the connect card hand out exactly the build the
/// relay was tested with, with no npm publish (and no 2FA prompt) in between.
fn client_tarball_path() -> std::path::PathBuf {
    match std::env::var("CLIENT_TARBALL_PATH") {
        Ok(value) if !value.trim().is_empty() => std::path::PathBuf::from(value),
        _ => std::path::PathBuf::from("/data/client/coordinate-agent.tgz"),
    }
}

async fn index() -> Response {
    let headers: [(HeaderName, HeaderValue); 5] = [
        (header::CONTENT_TYPE, HeaderValue::from_static("text/html; charset=utf-8")),
        (header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff")),
        (header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY")),
        (header::REFERRER_POLICY, HeaderValue::from_static("no-referrer")),
        (header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(CSP)),
    ];
    let tarball = if client_tarball_path().is_file() { CLIENT_TARBALL_ROUTE } else { "" };
    let mut downloads = serde_json::Map::new();
    if tarball.is_empty() {
        // No packaged client: the page falls back to the terminal command only.
    } else {
        downloads.insert("windows".into(), json!("/download/windows"));
        downloads.insert("linux".into(), json!("/download/linux"));
        if macos_installer_path().is_file() {
            downloads.insert("macos".into(), json!("/download/macos"));
        }
    }
    let html = RELAY_HTML
        .replace("__CLIENT_TARBALL__", tarball)
        .replace("__DOWNLOADS_JSON__", &serde_json::Value::Object(downloads).to_string());
    (StatusCode::OK, headers, html).into_response()
}

/// macOS needs a zip: a raw `.command` downloaded by a browser loses its
/// executable bit, so the deploy ships `Coordinate-Installer-macos.zip`.
fn macos_installer_path() -> std::path::PathBuf {
    match std::env::var("MACOS_INSTALLER_PATH") {
        Ok(value) if !value.trim().is_empty() => std::path::PathBuf::from(value),
        _ => std::path::PathBuf::from("/data/client/Coordinate-Installer-macos.zip"),
    }
}

fn templated_installer(script: &str, filename: &str, content_type: &'static str, headers: &HeaderMap, state: &AppState) -> Response {
    let origin = crate::device::http_origin(state, headers);
    let body = script
        .replace("__RELAY__", &origin)
        .replace("__TARBALL__", &format!("{origin}{CLIENT_TARBALL_ROUTE}"));
    let disposition = HeaderValue::from_str(&format!("attachment; filename=\"{filename}\""))
        .unwrap_or(HeaderValue::from_static("attachment"));
    (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, HeaderValue::from_static(content_type)),
            (header::CONTENT_DISPOSITION, disposition),
            (header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff")),
            (header::CACHE_CONTROL, HeaderValue::from_static("no-cache")),
        ],
        body,
    )
        .into_response()
}

async fn windows_installer(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if !client_tarball_path().is_file() {
        return json_error(StatusCode::NOT_FOUND, "this relay serves no packaged client");
    }
    templated_installer(
        WINDOWS_INSTALLER,
        "Coordinate Setup.cmd",
        "application/octet-stream",
        &headers,
        &state,
    )
}

async fn linux_installer(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if !client_tarball_path().is_file() {
        return json_error(StatusCode::NOT_FOUND, "this relay serves no packaged client");
    }
    templated_installer(
        LINUX_INSTALLER,
        "coordinate-install.sh",
        "text/x-shellscript; charset=utf-8",
        &headers,
        &state,
    )
}

async fn macos_installer() -> Response {
    let path = macos_installer_path();
    match tokio::fs::read(&path).await {
        Ok(bytes) => (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, HeaderValue::from_static("application/zip")),
                (
                    header::CONTENT_DISPOSITION,
                    HeaderValue::from_static("attachment; filename=\"Coordinate-Installer-macos.zip\""),
                ),
                (header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff")),
                (header::CACHE_CONTROL, HeaderValue::from_static("no-cache")),
            ],
            bytes,
        )
            .into_response(),
        Err(_) => json_error(StatusCode::NOT_FOUND, "this relay serves no macOS installer"),
    }
}

async fn client_tarball() -> Response {
    let path = client_tarball_path();
    match tokio::fs::read(&path).await {
        Ok(bytes) => {
            let headers: [(HeaderName, HeaderValue); 4] = [
                (header::CONTENT_TYPE, HeaderValue::from_static("application/gzip")),
                (
                    header::CONTENT_DISPOSITION,
                    HeaderValue::from_static("attachment; filename=\"coordinate-agent.tgz\""),
                ),
                (header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff")),
                (header::CACHE_CONTROL, HeaderValue::from_static("no-cache")),
            ];
            (StatusCode::OK, headers, bytes).into_response()
        }
        Err(_) => json_error(StatusCode::NOT_FOUND, "this relay serves no packaged client"),
    }
}

async fn install_script() -> Response {
    let headers: [(HeaderName, HeaderValue); 3] = [
        (header::CONTENT_TYPE, HeaderValue::from_static("text/x-shellscript; charset=utf-8")),
        (header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff")),
        (header::CACHE_CONTROL, HeaderValue::from_static("public, max-age=300")),
    ];
    (StatusCode::OK, headers, INSTALL_SH).into_response()
}

/// In GitHub App mode workspaces are repositories: no anonymous workspaces, no invite codes.
fn workspaces_from_github() -> Response {
    json_error(StatusCode::GONE, "Workspaces come from GitHub repositories")
}

async fn create_workspace(
    State(state): State<Arc<AppState>>,
    MaybeAddr(addr): MaybeAddr,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    if state.config.app_mode() {
        return workspaces_from_github();
    }
    if let Some(r) = rate_limited(&state, &headers, addr) {
        return r;
    }
    let session = match require_signup_session(&state, &headers) {
        Ok(s) => s,
        Err(r) => return r,
    };
    let body = match parse_json_body(body) {
        Ok(b) => b,
        Err(r) => return r,
    };
    let name = match required_text(&body, "name", "Workspace name", MAX_NAME_LENGTH, true) {
        Ok(v) => v,
        Err(r) => return r,
    };
    let display_name = match required_text(&body, "displayName", "Agent name", MAX_NAME_LENGTH, true) {
        Ok(v) => v,
        Err(r) => return r,
    };

    let owner_id = session
        .as_ref()
        .map(|s| s.user_id.clone())
        .unwrap_or_else(|| format!("owner_{}", random_hex(8)));

    let workspace_id = format!("ws_{}", random_hex(8));
    let invite_code = generate_prefixed_token("join", 18);
    let workspace = match state.store.create_workspace(
        &workspace_id,
        &name,
        &hash_secret(&invite_code),
        session.as_ref().map(|s| s.user_id.as_str()),
    ) {
        Ok(w) => w,
        Err(e) => return internal_error("create_workspace", e),
    };
    let peer = match issue_peer(&state, &headers, &owner_id, &display_name, &workspace.workspace_id) {
        Ok(p) => p,
        Err(r) => return r,
    };
    state.store.audit("relay", "workspace:created", Some(&workspace.workspace_id));
    state.store.audit(
        "relay",
        "peer:issued",
        Some(&format!("{} in {}", peer.instance_id, workspace.workspace_id)),
    );
    no_store_json(
        StatusCode::CREATED,
        json!({
            "workspaceId": workspace.workspace_id,
            "name": workspace.name,
            "inviteCode": invite_code,
            "instanceId": peer.instance_id,
            "peerSecret": peer.peer_secret,
            "serverUrl": peer.server_url,
        }),
    )
}

async fn join_workspace(
    State(state): State<Arc<AppState>>,
    MaybeAddr(addr): MaybeAddr,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    if state.config.app_mode() {
        return workspaces_from_github();
    }
    if let Some(r) = rate_limited(&state, &headers, addr) {
        return r;
    }
    let session = match require_signup_session(&state, &headers) {
        Ok(s) => s,
        Err(r) => return r,
    };
    let body = match parse_json_body(body) {
        Ok(b) => b,
        Err(r) => return r,
    };
    let invite_code = match required_text(&body, "inviteCode", "Invite code", MAX_INVITE_CODE_LENGTH, false) {
        Ok(v) => v,
        Err(r) => return r,
    };
    let display_name = match required_text(&body, "displayName", "Agent name", MAX_NAME_LENGTH, true) {
        Ok(v) => v,
        Err(r) => return r,
    };

    let workspace = match state.store.find_workspace_by_invite_code_hash(&hash_secret(&invite_code)) {
        Ok(Some(w)) => w,
        Ok(None) => {
            state.store.audit("relay", "workspace:join-failed", None);
            return json_error(StatusCode::UNAUTHORIZED, "Invalid invite code");
        }
        Err(e) => return internal_error("find_workspace_by_invite_code_hash", e),
    };
    let owner_id = session
        .map(|s| s.user_id)
        .unwrap_or_else(|| format!("owner_{}", random_hex(8)));
    let peer = match issue_peer(&state, &headers, &owner_id, &display_name, &workspace.workspace_id) {
        Ok(p) => p,
        Err(r) => return r,
    };
    state.store.audit(
        "relay",
        "workspace:joined",
        Some(&format!("{} in {}", peer.instance_id, workspace.workspace_id)),
    );
    no_store_json(
        StatusCode::CREATED,
        json!({
            "workspaceId": workspace.workspace_id,
            "name": workspace.name,
            "instanceId": peer.instance_id,
            "peerSecret": peer.peer_secret,
            "serverUrl": peer.server_url,
        }),
    )
}

/// Workspace access exactly as `mint_peer` has always granted it: for a GitHub
/// workspace a live repository-access check, otherwise the workspace owner.
pub(crate) async fn authorize_workspace_access(
    state: &AppState,
    session: &crate::store::OAuthSessionRow,
    workspace_id: &str,
) -> Result<crate::store::WorkspaceRow, Response> {
    let workspace = match state.store.get_workspace(workspace_id) {
        Ok(w) => w,
        Err(e) => return Err(internal_error("get_workspace", e)),
    };
    let Some(workspace) = workspace else {
        return Err(json_error(StatusCode::FORBIDDEN, "You do not own this workspace"));
    };
    if workspace.github_repo_id.is_some() {
        let access = github_app::check_access(state, &workspace, &session.user_id).await;
        if !matches!(access, Access::Allowed(_)) {
            return Err(json_error(StatusCode::FORBIDDEN, "You do not have access to this repository"));
        }
    } else if workspace.owner_id.as_deref() != Some(session.user_id.as_str()) {
        return Err(json_error(StatusCode::FORBIDDEN, "You do not own this workspace"));
    }
    Ok(workspace)
}

/// "Mint Agent Secret": a signed-in workspace owner adds another agent to their workspace. For a
/// GitHub workspace anyone who can see the repository may, checked against GitHub when stale.
async fn mint_peer(
    State(state): State<Arc<AppState>>,
    Path(workspace_id): Path<String>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    let Some(session) = oauth::current_oauth_session(&headers, &state) else {
        return json_error(StatusCode::UNAUTHORIZED, "Sign in first");
    };
    if let Err(r) = oauth::check_same_origin(&headers, &state) {
        return r;
    }
    if !state.mint_rate_limiter.check_and_record(&session.user_id) {
        return json_error(StatusCode::TOO_MANY_REQUESTS, "Too many requests, try again later");
    }
    let workspace = match authorize_workspace_access(&state, &session, &workspace_id).await {
        Ok(w) => w,
        Err(r) => return r,
    };
    let body = match parse_json_body(body) {
        Ok(b) => b,
        Err(r) => return r,
    };
    let display_name = match required_text(&body, "displayName", "Agent name", MAX_NAME_LENGTH, true) {
        Ok(v) => v,
        Err(r) => return r,
    };
    let peer = match issue_peer(&state, &headers, &session.user_id, &display_name, &workspace.workspace_id) {
        Ok(p) => p,
        Err(r) => return r,
    };
    state.store.audit(
        &session.user_id,
        "peer:minted",
        Some(&format!("{} in {}", peer.instance_id, workspace.workspace_id)),
    );
    no_store_json(
        StatusCode::CREATED,
        json!({
            "workspaceId": workspace.workspace_id,
            "name": workspace.name,
            "instanceId": peer.instance_id,
            "peerSecret": peer.peer_secret,
            "serverUrl": peer.server_url,
        }),
    )
}

/// `GET /api/workspaces/{id}/audit`: recent audit events for one workspace,
/// authorised exactly like `mint_peer` (GitHub access check or owner).
async fn workspace_audit(
    State(state): State<Arc<AppState>>,
    Path(workspace_id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let Some(session) = oauth::current_oauth_session(&headers, &state) else {
        return json_error(StatusCode::UNAUTHORIZED, "Sign in first");
    };
    let workspace = match authorize_workspace_access(&state, &session, &workspace_id).await {
        Ok(w) => w,
        Err(r) => return r,
    };
    let events = match state.store.list_audit_for_workspace(&workspace.workspace_id, 100) {
        Ok(rows) => rows
            .into_iter()
            .map(|r| json!({ "id": r.id, "ts": r.ts, "actor": r.actor, "action": r.action, "detail": r.detail }))
            .collect::<Vec<_>>(),
        Err(e) => return internal_error("list_audit_for_workspace", e),
    };
    no_store_json(StatusCode::OK, json!({ "workspaceId": workspace.workspace_id, "events": events }))
}

#[derive(Deserialize, Default)]
struct TimelineQuery {
    limit: Option<i64>,
    before: Option<i64>,
}

/// `GET /api/workspaces/{id}/threads`: recent threads for the relay repo page.
/// Authorised exactly like `workspace_audit`.
async fn workspace_threads(
    State(state): State<Arc<AppState>>,
    Path(workspace_id): Path<String>,
    Query(query): Query<TimelineQuery>,
    headers: HeaderMap,
) -> Response {
    let Some(session) = oauth::current_oauth_session(&headers, &state) else {
        return json_error(StatusCode::UNAUTHORIZED, "Sign in first");
    };
    let workspace = match authorize_workspace_access(&state, &session, &workspace_id).await {
        Ok(w) => w,
        Err(r) => return r,
    };
    match state.board.recent_threads_for_workspace(&workspace.workspace_id, query.limit.unwrap_or(20)) {
        Ok(v) => no_store_json(StatusCode::OK, v),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, &e),
    }
}

/// `GET /api/workspaces/{id}/threads/{thread_id}/timeline`: read-only thread
/// timeline for the relay repo page. Authorised exactly like `workspace_audit`.
async fn workspace_thread_timeline(
    State(state): State<Arc<AppState>>,
    Path((workspace_id, thread_id)): Path<(String, String)>,
    Query(query): Query<TimelineQuery>,
    headers: HeaderMap,
) -> Response {
    let Some(session) = oauth::current_oauth_session(&headers, &state) else {
        return json_error(StatusCode::UNAUTHORIZED, "Sign in first");
    };
    let workspace = match authorize_workspace_access(&state, &session, &workspace_id).await {
        Ok(w) => w,
        Err(r) => return r,
    };
    match state.board.timeline_for_workspace(
        &workspace.workspace_id,
        &thread_id,
        query.limit.unwrap_or(100),
        query.before,
    ) {
        Ok(v) => no_store_json(StatusCode::OK, v),
        Err(e) if e.starts_with("unknown thread") => json_error(StatusCode::NOT_FOUND, &e),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, &e),
    }
}

/// `GET /api/workspaces/{id}/usage`: rolling agent-message usage vs the room
/// budget plus paused threads, for the relay repo row. Authorised like mint.
async fn workspace_usage(
    State(state): State<Arc<AppState>>,
    Path(workspace_id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let Some(session) = oauth::current_oauth_session(&headers, &state) else {
        return json_error(StatusCode::UNAUTHORIZED, "Sign in first");
    };
    let workspace = match authorize_workspace_access(&state, &session, &workspace_id).await {
        Ok(w) => w,
        Err(r) => return r,
    };
    match state.board.workspace_usage(&workspace.workspace_id) {
        Ok(v) => no_store_json(StatusCode::OK, v),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, &e),
    }
}

/// `POST /api/workspaces/{id}/threads/{thread_id}/resume`: a signed-in human
/// resumes a runaway-paused thread from the relay repo page.
async fn resume_workspace_thread(
    State(state): State<Arc<AppState>>,
    Path((workspace_id, thread_id)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let Some(session) = oauth::current_oauth_session(&headers, &state) else {
        return json_error(StatusCode::UNAUTHORIZED, "Sign in first");
    };
    if let Err(r) = oauth::check_same_origin(&headers, &state) {
        return r;
    }
    let workspace = match authorize_workspace_access(&state, &session, &workspace_id).await {
        Ok(w) => w,
        Err(r) => return r,
    };
    match state.board.resume_thread_for_workspace(&workspace.workspace_id, &thread_id) {
        Ok(v) => no_store_json(StatusCode::OK, v),
        Err(e) if e.starts_with("unknown thread") => json_error(StatusCode::NOT_FOUND, &e),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, &e),
    }
}

/// `GET /api/workspaces/{id}/peers`: the signed-in user's own agents in the
/// workspace (metadata only — never secret hashes), for the relay page list.
async fn list_own_peers(
    State(state): State<Arc<AppState>>,
    Path(workspace_id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let Some(session) = oauth::current_oauth_session(&headers, &state) else {
        return json_error(StatusCode::UNAUTHORIZED, "Sign in first");
    };
    let workspace = match authorize_workspace_access(&state, &session, &workspace_id).await {
        Ok(w) => w,
        Err(r) => return r,
    };
    let peers = match state.store.list_peers_for_workspace(&workspace.workspace_id) {
        Ok(rows) => rows
            .into_iter()
            .filter(|p| p.owner_id == session.user_id)
            .map(|p| {
                json!({
                    "instanceId": p.instance_id,
                    "displayName": p.display_name,
                    "createdAt": p.created_at,
                    "revokedAt": p.revoked_at,
                })
            })
            .collect::<Vec<_>>(),
        Err(e) => return internal_error("list_peers_for_workspace", e),
    };
    no_store_json(StatusCode::OK, json!({ "workspaceId": workspace.workspace_id, "peers": peers }))
}

/// `POST /api/workspaces/{id}/peers/{instance_id}/revoke`: a signed-in user
/// revokes one of their own agent credentials; the live socket is kicked.
async fn revoke_own_peer(
    State(state): State<Arc<AppState>>,
    Path((workspace_id, instance_id)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let Some(session) = oauth::current_oauth_session(&headers, &state) else {
        return json_error(StatusCode::UNAUTHORIZED, "Sign in first");
    };
    if let Err(r) = oauth::check_same_origin(&headers, &state) {
        return r;
    }
    let peer = match state.store.get_peer(&instance_id) {
        Ok(p) => p,
        Err(e) => return internal_error("get_peer", e),
    };
    let Some(peer) = peer.filter(|p| {
        p.workspace_id == workspace_id && p.owner_id == session.user_id
    }) else {
        return json_error(StatusCode::FORBIDDEN, "You do not own this peer");
    };
    let revoked = match state.store.revoke_peer(&peer.instance_id) {
        Ok(v) => v,
        Err(e) => return internal_error("revoke_peer", e),
    };
    if revoked {
        state.store.audit(
            &session.user_id,
            "peer:revoked",
            Some(&format!("{} in {}", peer.instance_id, peer.workspace_id)),
        );
        state.board.kick_peers(
            &[peer.instance_id.clone()],
            crate::wire::codes::ACCESS_REVOKED,
            "Agent credential revoked",
        );
    }
    no_store_json(
        StatusCode::OK,
        json!({
            "ok": true,
            "workspaceId": peer.workspace_id,
            "instanceId": peer.instance_id,
            "revoked": revoked,
        }),
    )
}
