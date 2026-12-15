//! Optional OAuth2 sign-in (GitHub, Google, Discord) and the Discord bot-install flow.
//!
//! Every login uses the authorization-code flow with PKCE (S256), a single-use `state` row bound to
//! its provider, and a nonce cookie bound to the browser that started the flow (login-CSRF defence).

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::{Path, Query, State};
use axum::http::header::{ACCEPT, CACHE_CONTROL, COOKIE, LOCATION, SET_COOKIE, USER_AGENT};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

pub use crate::config::ProviderId;

use crate::auth::{generate_peer_secret, hash_secret, verify_secret};
use crate::github_app;
use crate::http::{client_ip, json_error, AppState, MaybeAddr};
use crate::store::{now_ms, NewOAuthSession, NewOAuthState, OAuthSessionRow, OAuthStateRow, Store};

/// Session cookie name (the `__Host-` prefix is added when served over HTTPS).
pub const COOKIE_NAME: &str = "coordinate_session";
const NONCE_COOKIE_NAME: &str = "coordinate_oauth";
const HOST_PREFIX: &str = "__Host-";
const SESSION_TTL_MS: i64 = 30 * 24 * 60 * 60 * 1000;
const STATE_TTL_MS: i64 = 10 * 60 * 1000;
const PROVIDER_TIMEOUT: Duration = Duration::from_secs(10);
/// Upper bound for a provider response body.
const MAX_PROVIDER_BODY: usize = 64 * 1024;
const MAX_NAME_CHARS: usize = 64;
const MAX_AVATAR_URL_LEN: usize = 512;
/// Upper bound on live pending sign-in states; beyond it new flows get 429.
const MAX_PENDING_STATES: i64 = 10_000;
const BOT_PERMISSIONS: &str = "536995920";
const PROVIDER_USER_AGENT: &str = concat!("coordinate-server/", env!("CARGO_PKG_VERSION"));

// ---------------------------------------------------------------- identity

/// The identity key that owns workspaces and sessions. It is stored in the legacy
/// `workspaces.owner_discord_id`, `peers.owner_discord_id` and `oauth_sessions.discord_user_id`
/// columns, whose names are kept.
///
/// GitHub and Google keys are namespaced `"<provider>:<subject>"`. Discord keys stay the bare
/// snowflake: those ids are already persisted as workspace owners and in sessions, and prefixing
/// them would orphan every existing workspace. The two forms cannot collide because Discord
/// snowflakes are digits only (enforced in `map_discord`) while every namespaced key contains `:`.
pub fn identity_key(provider: ProviderId, subject: &str) -> String {
    match provider {
        ProviderId::Discord => subject.to_string(),
        other => format!("{}:{subject}", other.as_str()),
    }
}

// ---------------------------------------------------------------- providers

/// Normalised, sanitised profile of the signed-in user.
#[derive(Debug, PartialEq, Eq)]
struct Profile {
    /// Stable provider-side identifier (never a mutable login name).
    subject: String,
    username: String,
    display_name: String,
    /// Discord avatar hash (legacy `avatar` column).
    avatar: Option<String>,
    avatar_url: Option<String>,
}

/// Static description of one provider: endpoints, scope and how to read its userinfo.
struct ProviderSpec {
    authorize_url: String,
    token_url: String,
    userinfo_url: String,
    scope: &'static str,
    map_user: fn(&Value) -> Option<Profile>,
}

fn spec(state: &AppState, provider: ProviderId) -> ProviderSpec {
    let trim = |base: &str| base.trim_end_matches('/').to_string();
    match provider {
        ProviderId::Github => ProviderSpec {
            authorize_url: format!("{}/login/oauth/authorize", trim(&state.github_web_base)),
            token_url: format!("{}/login/oauth/access_token", trim(&state.github_web_base)),
            userinfo_url: format!("{}/user", trim(&state.github_api_base)),
            scope: "read:user",
            map_user: map_github,
        },
        ProviderId::Google => ProviderSpec {
            authorize_url: format!("{}/o/oauth2/v2/auth", trim(&state.google_accounts_base)),
            token_url: format!("{}/token", trim(&state.google_token_base)),
            userinfo_url: format!("{}/v1/userinfo", trim(&state.google_userinfo_base)),
            scope: "openid profile",
            map_user: map_google,
        },
        ProviderId::Discord => ProviderSpec {
            authorize_url: format!("{}/oauth2/authorize", trim(&state.discord_api_base)),
            token_url: format!("{}/api/v10/oauth2/token", trim(&state.discord_api_base)),
            userinfo_url: format!("{}/api/v10/users/@me", trim(&state.discord_api_base)),
            scope: "identify",
            map_user: map_discord,
        },
    }
}

/// Invisible or direction-changing characters that render as nothing (or reorder text): the
/// format (Cf), line/paragraph separator (Zl, Zp) characters and the blank "filler" letters.
fn is_invisible(c: char) -> bool {
    matches!(
        c,
        '\u{00AD}'
            | '\u{034F}'
            | '\u{061C}'
            | '\u{115F}'..='\u{1160}'
            | '\u{17B4}'..='\u{17B5}'
            | '\u{180E}'
            | '\u{200B}'..='\u{200F}'
            | '\u{2028}'..='\u{202E}'
            | '\u{2060}'..='\u{206F}'
            | '\u{2800}'
            | '\u{3164}'
            | '\u{FEFF}'
            | '\u{FFA0}'
            | '\u{FFF9}'..='\u{FFFB}'
            | '\u{E0000}'..='\u{E0FFF}'
    )
}

/// Provider-supplied text is untrusted: drop control and invisible characters, trim, cap length.
/// `None` when nothing visible is left, so callers fall back to another field.
fn clean_text(raw: &str, max_chars: usize) -> Option<String> {
    let filtered: String = raw.chars().filter(|c| !c.is_control() && !is_invisible(*c)).collect();
    let capped: String = filtered.trim().chars().take(max_chars).collect();
    let capped = capped.trim();
    (!capped.is_empty()).then(|| capped.to_string())
}

fn text_field(v: &Value, key: &str) -> Option<String> {
    v.get(key).and_then(Value::as_str).and_then(|s| clean_text(s, MAX_NAME_CHARS))
}

/// Accepts only absolute `https://` URLs without embedded credentials.
fn safe_https_url(raw: &str) -> Option<String> {
    if raw.len() > MAX_AVATAR_URL_LEN || raw.chars().any(char::is_control) {
        return None;
    }
    let url = url::Url::parse(raw).ok()?;
    let ok = url.scheme() == "https" && url.host_str().is_some() && url.username().is_empty() && url.password().is_none();
    ok.then(|| url.to_string())
}

fn map_github(v: &Value) -> Option<Profile> {
    // The numeric id is the identity; `login` can be renamed and later reused by someone else.
    let id = v.get("id")?.as_u64().filter(|id| *id > 0)?;
    let subject = id.to_string();
    let login = text_field(v, "login");
    let username = login.clone().unwrap_or_else(|| subject.clone());
    Some(Profile {
        display_name: text_field(v, "name").unwrap_or_else(|| username.clone()),
        username,
        avatar: None,
        avatar_url: v.get("avatar_url").and_then(Value::as_str).and_then(safe_https_url),
        subject,
    })
}

fn map_google(v: &Value) -> Option<Profile> {
    let sub = v.get("sub")?.as_str()?;
    if sub.is_empty() || sub.len() > 255 || !sub.chars().all(|c| c.is_ascii_graphic()) {
        return None;
    }
    let display_name = text_field(v, "name")
        .or_else(|| text_field(v, "given_name"))
        .unwrap_or_else(|| "Google user".to_string());
    Some(Profile {
        subject: sub.to_string(),
        username: display_name.clone(),
        display_name,
        avatar: None,
        avatar_url: v.get("picture").and_then(Value::as_str).and_then(safe_https_url),
    })
}

fn map_discord(v: &Value) -> Option<Profile> {
    let id = v.get("id")?.as_str()?;
    // Digits only: keeps bare Discord identity keys disjoint from namespaced ones (see `identity_key`).
    if id.is_empty() || id.len() > 32 || !id.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let username = text_field(v, "username").unwrap_or_else(|| id.to_string());
    let avatar = v
        .get("avatar")
        .and_then(Value::as_str)
        .filter(|h| !h.is_empty() && h.len() <= 64 && h.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'))
        .map(str::to_string);
    Some(Profile {
        display_name: text_field(v, "global_name").unwrap_or_else(|| username.clone()),
        username,
        avatar_url: avatar.as_deref().map(|h| discord_avatar_url(id, h)),
        avatar,
        subject: id.to_string(),
    })
}

fn discord_avatar_url(user_id: &str, hash: &str) -> String {
    format!("https://cdn.discordapp.com/avatars/{user_id}/{hash}.png")
}

// ------------------------------------------------------------------- PKCE

/// `base64url(sha256(verifier))` without padding (RFC 7636 S256).
fn pkce_challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

// ---------------------------------------------------------------- http utils

fn pct(value: &str) -> String {
    url::form_urlencoded::byte_serialize(value.as_bytes()).collect::<String>().replace('+', "%20")
}

fn build_url(base: &str, pairs: &[(&str, &str)]) -> String {
    let query = pairs.iter().map(|(k, v)| format!("{k}={}", pct(v))).collect::<Vec<_>>().join("&");
    let sep = if base.contains('?') { '&' } else { '?' };
    format!("{base}{sep}{query}")
}

fn redirect(location: &str) -> Response {
    match HeaderValue::from_str(location) {
        Ok(v) => (StatusCode::FOUND, [(LOCATION, v), (CACHE_CONTROL, HeaderValue::from_static("no-store"))])
            .into_response(),
        Err(_) => internal_error(),
    }
}

fn internal_error() -> Response {
    json_error(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
}

fn bad_state() -> Response {
    json_error(StatusCode::BAD_REQUEST, "Invalid or expired state")
}

fn with_cookie(mut response: Response, cookie: &str) -> Response {
    if let Ok(v) = HeaderValue::from_str(cookie) {
        response.headers_mut().append(SET_COOKIE, v);
    }
    response
}

fn is_https(headers: &HeaderMap, state: &AppState) -> bool {
    if let Some(u) = state.config.public_url.as_deref() {
        let u = u.to_ascii_lowercase();
        if u.starts_with("https://") || u.starts_with("wss://") {
            return true;
        }
    }
    headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(',').next())
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("https"))
}

/// Cookie name for the current transport. Over HTTPS the `__Host-` prefix makes browsers refuse
/// cookies that carry a `Domain` or are set by a sibling subdomain or over plain HTTP.
fn cookie_name(base: &str, secure: bool) -> String {
    if secure {
        format!("{HOST_PREFIX}{base}")
    } else {
        base.to_string()
    }
}

fn build_cookie(name: &str, value: &str, max_age: i64, secure: bool) -> String {
    format!(
        "{name}={value}; HttpOnly; SameSite=Lax; Path=/; Max-Age={max_age}{}",
        if secure { "; Secure" } else { "" }
    )
}

fn cookie_value(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get_all(COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .filter_map(|pair| pair.trim().split_once('='))
        .find(|(n, value)| *n == name && !value.is_empty() && value.len() <= 256)
        .map(|(_, value)| value.to_string())
}

fn session_token(headers: &HeaderMap, state: &AppState) -> Option<String> {
    cookie_value(headers, &cookie_name(COOKIE_NAME, is_https(headers, state)))
}

/// The non-expired OAuth session identified by the session cookie, if any.
///
/// The cookie holds a 256-bit random token; only its SHA-256 is stored and looked up, so the
/// token itself is never compared and the lookup leaks nothing useful through timing.
pub fn current_oauth_session(headers: &HeaderMap, state: &AppState) -> Option<OAuthSessionRow> {
    let token = session_token(headers, state)?;
    state.store.get_oauth_session(&hash_secret(&token), now_ms()).ok().flatten()
}

fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok()).map(str::trim).filter(|v| !v.is_empty())
}

/// `https://host[:port]` form of `PUBLIC_URL` (ws schemes mapped, `/link` and trailing `/` dropped).
fn public_base(state: &AppState) -> Option<String> {
    let public = state.config.public_url.as_deref()?.trim();
    let lower = public.to_ascii_lowercase();
    let base = if lower.starts_with("wss://") {
        format!("https://{}", &public["wss://".len()..])
    } else if lower.starts_with("ws://") {
        format!("http://{}", &public["ws://".len()..])
    } else {
        public.to_string()
    };
    let base = base.trim_end_matches('/');
    Some(base.strip_suffix("/link").unwrap_or(base).to_string())
}

fn request_host(headers: &HeaderMap) -> Option<&str> {
    header_str(headers, "host")
        .filter(|h| h.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':' | '[' | ']')))
}

// ------------------------------------------------------------------ CSRF

fn origin_allowed(origin: &str, headers: &HeaderMap, state: &AppState) -> bool {
    let origin = origin.to_ascii_lowercase();
    let origin = origin.trim_end_matches('/');
    // The configured public URL and the registered callback overrides name this server's origins.
    let configured = public_base(state)
        .into_iter()
        .chain(ProviderId::ALL.into_iter().filter_map(|p| state.config.provider_redirect_override(p).map(str::to_string)));
    for url in configured {
        if let Ok(u) = url::Url::parse(url.trim()) {
            if u.origin().ascii_serialization() == origin {
                return true;
            }
        }
    }
    request_host(headers).is_some_and(|host| {
        let scheme = if is_https(headers, state) { "https" } else { "http" };
        origin == format!("{scheme}://{}", host.to_ascii_lowercase())
    })
}

/// Rejects cross-origin browser requests to state-changing endpoints.
///
/// * `Sec-Fetch-Site` other than `same-origin`/`none` (cross-site, and also same-site siblings) is refused.
/// * A present `Origin` must be this server's own origin.
/// * Without `Origin`, a request is allowed only if the browser vouched for it via `Sec-Fetch-Site`,
///   or it carries no cookie at all (a non-browser client has nothing to be forged against).
pub fn check_same_origin(headers: &HeaderMap, state: &AppState) -> Result<(), Response> {
    let reject = || json_error(StatusCode::FORBIDDEN, "Cross-origin request rejected");
    let fetch_site = header_str(headers, "sec-fetch-site");
    if fetch_site.is_some_and(|s| !s.eq_ignore_ascii_case("same-origin") && !s.eq_ignore_ascii_case("none")) {
        return Err(reject());
    }
    match header_str(headers, "origin") {
        Some(origin) if origin_allowed(origin, headers, state) => Ok(()),
        Some(_) => Err(reject()),
        None if fetch_site.is_some() || !headers.contains_key(COOKIE) => Ok(()),
        None => Err(reject()),
    }
}

// ------------------------------------------------------------ flow helpers

fn rate_limited(state: &AppState, headers: &HeaderMap, addr: Option<SocketAddr>) -> Option<Response> {
    if state.oauth_rate_limiter.check_and_record(&client_ip(&state.config, headers, addr)) {
        None
    } else {
        Some(json_error(StatusCode::TOO_MANY_REQUESTS, "Too many requests, try again later"))
    }
}

/// The URL the provider sends the browser back to.
fn redirect_uri(state: &AppState, headers: &HeaderMap, provider: ProviderId) -> String {
    if let Some(uri) = state.config.provider_redirect_override(provider) {
        return uri.to_string();
    }
    let path = format!("/auth/{}/callback", provider.as_str());
    if let Some(base) = public_base(state) {
        return format!("{base}{path}");
    }
    let proto = if is_https(headers, state) { "https" } else { "http" };
    let host = request_host(headers).unwrap_or("localhost");
    format!("{proto}://{host}{path}")
}

/// Resolves `/auth/<id>` to a configured provider, or the error response to send.
fn resolve_provider(state: &AppState, id: &str) -> Result<ProviderId, Response> {
    let provider = ProviderId::parse(id).ok_or_else(|| json_error(StatusCode::NOT_FOUND, "Unknown provider"))?;
    if state.config.provider_enabled(provider) {
        Ok(provider)
    } else {
        Err(json_error(StatusCode::SERVICE_UNAVAILABLE, &format!("{} OAuth is not configured", provider.display_name())))
    }
}

struct Flow {
    state: String,
    nonce: String,
    verifier: Option<String>,
}

/// Creates the server-side state row (state and nonce are stored hashed; the PKCE verifier is
/// stored as-is because the token exchange needs it).
fn start_flow(
    state: &AppState,
    kind: &str,
    workspace_id: Option<&str>,
    provider: ProviderId,
    pkce: bool,
) -> Result<Flow, Response> {
    let flow = Flow {
        state: generate_peer_secret(),
        nonce: generate_peer_secret(),
        verifier: pkce.then(generate_peer_secret),
    };
    let now = now_ms();
    let _ = state.store.purge_expired_oauth_states(now);
    let created = state
        .store
        .create_oauth_state_capped(
            &NewOAuthState {
                state: &hash_secret(&flow.state),
                kind,
                workspace_id,
                provider: provider.as_str(),
                nonce_hash: &hash_secret(&flow.nonce),
                code_verifier: flow.verifier.as_deref(),
                expires_at: now + STATE_TTL_MS,
            },
            MAX_PENDING_STATES,
        )
        .map_err(|e| {
            tracing::error!("create_oauth_state: {e}");
            internal_error()
        })?;
    if !created {
        return Err(json_error(StatusCode::TOO_MANY_REQUESTS, "Too many requests, try again later"));
    }
    Ok(flow)
}

/// Nonce cookie name, bound to one flow so concurrent flows (other tabs or providers) never
/// overwrite each other and a stray callback can only touch the cookie of the state it names.
fn nonce_cookie_name(state_token: &str, secure: bool) -> String {
    let tag: String = hash_secret(state_token).chars().take(16).collect();
    cookie_name(&format!("{NONCE_COOKIE_NAME}_{tag}"), secure)
}

fn nonce_cookie(flow: &Flow, secure: bool) -> String {
    build_cookie(&nonce_cookie_name(&flow.state, secure), &flow.nonce, STATE_TTL_MS / 1000, secure)
}

// ----------------------------------------------------------------- routes

/// `GET /auth/providers`
pub async fn providers(State(state): State<Arc<AppState>>) -> Response {
    no_store(Json(json!({ "providers": provider_list(&state) })).into_response())
}

/// Providers offered for sign-in. In GitHub App mode only GitHub, whatever else is configured:
/// identities are GitHub ids and workspaces are repositories.
fn provider_list(state: &AppState) -> Vec<Value> {
    let app_mode = state.config.app_mode();
    state
        .config
        .providers()
        .into_iter()
        .filter(|p| !app_mode || *p == ProviderId::Github)
        .map(|p| json!({ "id": p.as_str(), "name": p.display_name() }))
        .collect()
}

fn no_store(mut response: Response) -> Response {
    response.headers_mut().insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

/// `GET /auth/{provider}`
pub async fn login(
    State(state): State<Arc<AppState>>,
    Path(provider): Path<String>,
    MaybeAddr(addr): MaybeAddr,
    headers: HeaderMap,
) -> Response {
    let provider = match resolve_provider(&state, &provider) {
        Ok(p) => p,
        Err(r) => return r,
    };
    if let Some(r) = rate_limited(&state, &headers, addr) {
        return r;
    }
    let flow = match start_flow(&state, "login", None, provider, true) {
        Ok(f) => f,
        Err(r) => return r,
    };
    let Some((client_id, _)) = state.config.provider_credentials(provider) else {
        return internal_error();
    };
    let spec = spec(&state, provider);
    let challenge = pkce_challenge(flow.verifier.as_deref().unwrap_or_default());
    let redirect_uri = redirect_uri(&state, &headers, provider);
    let url = build_url(
        &spec.authorize_url,
        &[
            ("client_id", client_id),
            ("response_type", "code"),
            ("redirect_uri", &redirect_uri),
            ("scope", spec.scope),
            ("state", &flow.state),
            ("code_challenge", &challenge),
            ("code_challenge_method", "S256"),
        ],
    );
    let secure = is_https(&headers, &state);
    with_cookie(redirect(&url), &nonce_cookie(&flow, secure))
}

#[derive(Deserialize)]
pub struct BotQuery {
    #[serde(rename = "workspaceId")]
    workspace_id: Option<String>,
}

/// `GET /auth/discord/bot?workspaceId=...` (needs a signed-in owner of any provider)
pub async fn bot_install(
    State(state): State<Arc<AppState>>,
    MaybeAddr(addr): MaybeAddr,
    headers: HeaderMap,
    Query(query): Query<BotQuery>,
) -> Response {
    let provider = ProviderId::Discord;
    if let Err(r) = resolve_provider(&state, provider.as_str()) {
        return r;
    }
    if let Some(r) = rate_limited(&state, &headers, addr) {
        return r;
    }
    let Some(session) = current_oauth_session(&headers, &state) else {
        return json_error(StatusCode::UNAUTHORIZED, "Sign in first");
    };
    let Some(workspace_id) = query.workspace_id.filter(|w| !w.is_empty()) else {
        return json_error(StatusCode::BAD_REQUEST, "workspaceId is required");
    };
    if !owns_workspace(&state.store, &session, &workspace_id) {
        return json_error(StatusCode::FORBIDDEN, "You do not own this workspace");
    }
    // The bot flow never exchanges the code, so there is no PKCE verifier.
    let flow = match start_flow(&state, "bot", Some(&workspace_id), provider, false) {
        Ok(f) => f,
        Err(r) => return r,
    };
    let Some((client_id, _)) = state.config.provider_credentials(provider) else {
        return internal_error();
    };
    let redirect_uri = redirect_uri(&state, &headers, provider);
    let url = build_url(
        &spec(&state, provider).authorize_url,
        &[
            ("client_id", client_id),
            ("response_type", "code"),
            ("scope", "bot applications.commands"),
            ("permissions", BOT_PERMISSIONS),
            ("redirect_uri", &redirect_uri),
            ("state", &flow.state),
        ],
    );
    let secure = is_https(&headers, &state);
    with_cookie(redirect(&url), &nonce_cookie(&flow, secure))
}

/// A Discord id: 17 to 20 ASCII digits.
fn is_snowflake(id: &str) -> bool {
    (17..=20).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit())
}

fn owns_workspace(store: &Store, session: &OAuthSessionRow, workspace_id: &str) -> bool {
    matches!(
        store.get_workspace(workspace_id),
        Ok(Some(w)) if w.owner_discord_id.as_deref() == Some(session.discord_user_id.as_str())
    )
}

#[derive(Deserialize)]
pub struct CallbackQuery {
    code: Option<String>,
    state: Option<String>,
    guild_id: Option<String>,
    error: Option<String>,
    /// Sent by GitHub after an App install when "request user authorization during installation" is on.
    installation_id: Option<String>,
}

/// `GET /auth/{provider}/callback?code=...&state=...`
pub async fn callback(
    State(state): State<Arc<AppState>>,
    Path(provider): Path<String>,
    MaybeAddr(addr): MaybeAddr,
    headers: HeaderMap,
    Query(query): Query<CallbackQuery>,
) -> Response {
    let provider = match resolve_provider(&state, &provider) {
        Ok(p) => p,
        Err(r) => return r,
    };
    if let Some(r) = rate_limited(&state, &headers, addr) {
        return r;
    }
    // An App install return carries no `state` of ours: restart the login so the repository list refreshes.
    if provider == ProviderId::Github
        && state.config.app_mode()
        && query.state.is_none()
        && query.installation_id.is_some()
    {
        return redirect("/auth/github");
    }
    let state_token = query.state.clone().unwrap_or_default();
    let (response, consumed) = finish_callback(&state, &headers, provider, query).await;
    // The nonce is single-use, but only a callback whose state really existed may retire it.
    if !consumed {
        return response;
    }
    let secure = is_https(&headers, &state);
    with_cookie(response, &build_cookie(&nonce_cookie_name(&state_token, secure), "", 0, secure))
}

/// The response, and whether the `state` matched a pending flow (and was thereby consumed).
async fn finish_callback(
    state: &AppState,
    headers: &HeaderMap,
    provider: ProviderId,
    query: CallbackQuery,
) -> (Response, bool) {
    let Some(state_token) = query.state.as_deref().filter(|s| !s.is_empty() && s.len() <= 256) else {
        return (bad_state(), false);
    };
    // Consuming first makes the state single-use even when a later check fails.
    let row = match state.store.consume_oauth_state(&hash_secret(state_token), now_ms()) {
        Ok(Some(row)) => row,
        Ok(None) => return (bad_state(), false),
        Err(e) => {
            tracing::error!("consume_oauth_state: {e}");
            return (internal_error(), false);
        }
    };
    (complete_flow(state, headers, provider, &query, row, state_token).await, true)
}

async fn complete_flow(
    state: &AppState,
    headers: &HeaderMap,
    provider: ProviderId,
    query: &CallbackQuery,
    row: OAuthStateRow,
    state_token: &str,
) -> Response {
    // A state issued for one provider is worthless on another provider's callback.
    if row.provider != provider.as_str() {
        return bad_state();
    }
    // The browser finishing the flow must be the one that started it.
    let secure = is_https(headers, state);
    let nonce_ok = match (cookie_value(headers, &nonce_cookie_name(state_token, secure)), row.nonce_hash.as_deref()) {
        (Some(nonce), Some(expected)) => verify_secret(&nonce, expected),
        _ => false,
    };
    if !nonce_ok {
        return bad_state();
    }
    if query.error.is_some() {
        // The user declined on the consent screen.
        return redirect("/");
    }

    if row.kind == "bot" {
        let (Some(workspace_id), Some(guild_id)) = (row.workspace_id.as_deref(), query.guild_id.as_deref()) else {
            return json_error(StatusCode::BAD_REQUEST, "Missing guild_id");
        };
        if !is_snowflake(guild_id) {
            return json_error(StatusCode::BAD_REQUEST, "Invalid guild_id");
        }
        // Only the workspace owner may bind a guild, even with a valid state.
        let Some(session) = current_oauth_session(headers, state) else {
            return json_error(StatusCode::UNAUTHORIZED, "Sign in first");
        };
        if !owns_workspace(&state.store, &session, workspace_id) {
            return json_error(StatusCode::FORBIDDEN, "You do not own this workspace");
        }
        return match state.store.set_workspace_discord_guild(workspace_id, guild_id) {
            Ok(true) => {
                state.store.audit(
                    &session.discord_user_id,
                    "workspace:discord-connected",
                    Some(&format!("{workspace_id} guild {guild_id}")),
                );
                redirect("/")
            }
            Ok(false) => json_error(StatusCode::NOT_FOUND, "Workspace not found"),
            Err(e) => {
                tracing::error!("set_workspace_discord_guild: {e}");
                internal_error()
            }
        };
    }

    if row.kind != "login" {
        return bad_state();
    }
    let Some(code) = query.code.as_deref().filter(|c| !c.is_empty() && c.len() <= 2048) else {
        return json_error(StatusCode::BAD_REQUEST, "Missing code");
    };
    let Some(verifier) = row.code_verifier.as_deref() else {
        return bad_state();
    };

    let (profile, access_token) = match exchange_code(state, headers, provider, code, verifier).await {
        Ok(p) => p,
        Err(message) => {
            tracing::warn!("{} login failed: {message}", provider.as_str());
            return json_error(StatusCode::BAD_GATEWAY, &format!("{} login failed", provider.display_name()));
        }
    };

    // Always a brand-new token (no session fixation); a session presented with this request is retired.
    if let Some(old) = session_token(headers, state) {
        let _ = state.store.delete_oauth_session(&hash_secret(&old));
    }
    let _ = state.store.purge_expired_oauth_sessions(now_ms());
    let token = generate_peer_secret();
    let identity = identity_key(provider, &profile.subject);
    if let Err(e) = state.store.create_oauth_session(&NewOAuthSession {
        session_token_hash: &hash_secret(&token),
        identity: &identity,
        provider: provider.as_str(),
        username: &profile.username,
        display_name: &profile.display_name,
        avatar: profile.avatar.as_deref(),
        avatar_url: profile.avatar_url.as_deref(),
        expires_at: now_ms() + SESSION_TTL_MS,
    }) {
        tracing::error!("create_oauth_session: {e}");
        return internal_error();
    }
    state.store.audit(&identity, &format!("auth:{}-login", provider.as_str()), Some(&profile.username));
    if provider == ProviderId::Github && state.config.app_mode() {
        sync_github(state, &identity, access_token).await;
    }
    with_cookie(
        redirect("/"),
        &build_cookie(&cookie_name(COOKIE_NAME, secure), &token, SESSION_TTL_MS / 1000, secure),
    )
}

/// Login sync in GitHub App mode. The user's token lives only inside this call. A failed sync is
/// logged and leaves memberships as they were; the login itself still succeeds.
async fn sync_github(state: &AppState, identity: &str, access_token: String) {
    match tokio::time::timeout(github_app::SYNC_DEADLINE, github_app::sync_user(state, identity, &access_token)).await {
        Ok(Ok(report)) => state.store.audit(
            identity,
            "github:synced",
            Some(&format!("{} repos, {} removed{}", report.repos, report.removed, if report.complete { "" } else { ", partial" })),
        ),
        Ok(Err(message)) => tracing::warn!("github sync failed: {message}"),
        Err(_) => tracing::warn!("github sync timed out"),
    }
}

/// Reads a provider response as JSON, refusing bodies over [`MAX_PROVIDER_BODY`].
async fn read_json(mut res: reqwest::Response) -> Result<Value, String> {
    if res.content_length().is_some_and(|len| len > MAX_PROVIDER_BODY as u64) {
        return Err("response too large".to_string());
    }
    let mut body = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|e| format!("body read: {e}"))? {
        if body.len() + chunk.len() > MAX_PROVIDER_BODY {
            return Err("response too large".to_string());
        }
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&body).map_err(|_| "response is not JSON".to_string())
}

/// Authorization-code exchange (with the PKCE verifier) followed by the userinfo request. Returns
/// the profile and the access token (for the GitHub App login sync; never stored).
/// Error strings are for the server log only and never contain secrets, codes or tokens.
async fn exchange_code(
    state: &AppState,
    headers: &HeaderMap,
    provider: ProviderId,
    code: &str,
    verifier: &str,
) -> Result<(Profile, String), String> {
    let (client_id, client_secret) =
        state.config.provider_credentials(provider).ok_or_else(|| "provider not configured".to_string())?;
    let spec = spec(state, provider);
    let redirect = redirect_uri(state, headers, provider);

    let token_res = state
        .http_client
        .post(&spec.token_url)
        .timeout(PROVIDER_TIMEOUT)
        .header(ACCEPT, "application/json")
        .header(USER_AGENT, PROVIDER_USER_AGENT)
        .form(&[
            ("client_id", client_id),
            ("client_secret", client_secret),
            ("grant_type", "authorization_code"),
            ("code", code),
            ("redirect_uri", redirect.as_str()),
            ("code_verifier", verifier),
        ])
        .send()
        .await
        .map_err(|e| format!("token request: {}", e.without_url()))?;
    if !token_res.status().is_success() {
        return Err(format!("token endpoint returned {}", token_res.status()));
    }
    let token_body = read_json(token_res).await.map_err(|e| format!("token body: {e}"))?;
    let access_token = token_body
        .get("access_token")
        .and_then(Value::as_str)
        .filter(|t| !t.is_empty() && t.len() <= 4096)
        .ok_or_else(|| "token response has no access_token".to_string())?;

    let accept = if provider == ProviderId::Github { "application/vnd.github+json" } else { "application/json" };
    let mut user_req = state
        .http_client
        .get(&spec.userinfo_url)
        .timeout(PROVIDER_TIMEOUT)
        .header(ACCEPT, accept)
        .header(USER_AGENT, PROVIDER_USER_AGENT)
        .bearer_auth(access_token);
    if provider == ProviderId::Github {
        user_req = user_req.header("X-GitHub-Api-Version", "2022-11-28");
    }
    let user_res = user_req.send().await.map_err(|e| format!("user request: {}", e.without_url()))?;
    if !user_res.status().is_success() {
        return Err(format!("user endpoint returned {}", user_res.status()));
    }
    let user = read_json(user_res).await.map_err(|e| format!("user body: {e}"))?;
    let profile = (spec.map_user)(&user).ok_or_else(|| "user response is missing a valid id".to_string())?;
    Ok((profile, access_token.to_string()))
}

/// `GET /auth/me`
pub async fn me(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let providers = provider_list(&state);
    let Some(session) = current_oauth_session(&headers, &state) else {
        return no_store(Json(json!({ "authenticated": false, "providers": providers })).into_response());
    };
    let app = state.config.github_app.as_ref().filter(|_| state.config.app_mode());
    let mut workspaces = state
        .store
        .list_workspaces_for_owner(&session.discord_user_id)
        .unwrap_or_default()
        .into_iter()
        .map(|w| {
            let mut entry = json!({
                "workspaceId": w.workspace_id,
                "name": w.name,
                "discordGuildId": w.discord_guild_id,
                "createdAt": w.created_at,
            });
            if app.is_some() {
                entry["fullName"] = Value::Null;
                entry["permission"] = Value::Null;
                entry["github"] = json!(false);
            }
            entry
        })
        .collect::<Vec<_>>();
    if app.is_some() {
        for (w, permission) in github_app::visible_workspaces(&state, &session.discord_user_id).await {
            workspaces.push(json!({
                "workspaceId": w.workspace_id,
                "name": w.name,
                "discordGuildId": w.discord_guild_id,
                "createdAt": w.created_at,
                "fullName": w.github_full_name,
                "permission": permission,
                "github": true,
            }));
        }
    }
    // Sessions created before multi-provider login only stored the Discord avatar hash.
    let avatar_url = session.avatar_url.clone().or_else(|| {
        let hash = session.avatar.as_deref()?;
        (session.provider == ProviderId::Discord.as_str()).then(|| discord_avatar_url(&session.discord_user_id, hash))
    });
    let mut body = json!({
        "authenticated": true,
        "providers": providers,
        "user": {
            "id": session.discord_user_id,
            "provider": session.provider,
            "username": session.username,
            "displayName": session.display_name,
            "avatarUrl": avatar_url,
        },
        "workspaces": workspaces,
    });
    if let Some(app) = app {
        body["githubApp"] = json!({ "enabled": true, "installUrl": app.install_url() });
    }
    no_store(Json(body).into_response())
}

/// `POST /auth/logout`
pub async fn logout(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if let Err(r) = check_same_origin(&headers, &state) {
        return r;
    }
    if let Some(token) = session_token(&headers, &state) {
        let _ = state.store.delete_oauth_session(&hash_secret(&token));
    }
    let secure = is_https(&headers, &state);
    with_cookie(
        no_store(Json(json!({ "ok": true })).into_response()),
        &build_cookie(&cookie_name(COOKIE_NAME, secure), "", 0, secure),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pkce_matches_rfc7636_vector() {
        assert_eq!(
            pkce_challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }

    #[test]
    fn identity_keys_are_namespaced_except_discord() {
        assert_eq!(identity_key(ProviderId::Github, "123"), "github:123");
        assert_eq!(identity_key(ProviderId::Google, "abc"), "google:abc");
        assert_eq!(identity_key(ProviderId::Discord, "1234567890"), "1234567890");
    }

    #[test]
    fn clean_text_strips_controls_and_caps_length() {
        assert_eq!(clean_text("  Al\u{0}ice\n\u{202E}x ", 64).as_deref(), Some("Alicex"));
        assert_eq!(clean_text("\u{7}\u{200B}  ", 64), None);
        assert_eq!(clean_text(&"a".repeat(200), 64).unwrap().chars().count(), 64);
        assert_eq!(clean_text(&"é".repeat(200), 64).unwrap().chars().count(), 64);
    }

    #[test]
    fn clean_text_drops_invisible_characters() {
        for blank in ["\u{3164}", "\u{2060}", "\u{115F}", "\u{061C}", "\u{00AD}", "\u{180E}", "\u{2800}", "\u{2028}", "\u{E0041}"] {
            assert_eq!(clean_text(blank, 64), None, "{blank:?}");
            assert_eq!(clean_text(&format!("a{blank}b"), 64).as_deref(), Some("ab"), "{blank:?}");
        }
        // A blank display name falls back to the login.
        assert_eq!(map_github(&json!({"id": 5, "login": "x", "name": "\u{3164}"})).unwrap().display_name, "x");
        assert_eq!(clean_text("Zoë 🎉", 64).as_deref(), Some("Zoë 🎉"));
    }

    #[test]
    fn snowflakes_are_17_to_20_digits() {
        assert!(is_snowflake("12345678901234567"));
        assert!(is_snowflake("12345678901234567890"));
        for bad in ["", "1", "1234567890123456", "123456789012345678901", "1234567890123456a", "1234567890123456\n"] {
            assert!(!is_snowflake(bad), "{bad:?}");
        }
    }

    #[test]
    fn avatar_urls_must_be_plain_https() {
        assert!(safe_https_url("https://avatars.githubusercontent.com/u/1?v=4").is_some());
        assert_eq!(safe_https_url("http://a.example/x.png"), None);
        assert_eq!(safe_https_url("javascript:alert(1)"), None);
        assert_eq!(safe_https_url("data:image/png;base64,AAAA"), None);
        assert_eq!(safe_https_url("https://user:pw@a.example/x.png"), None);
        assert_eq!(safe_https_url("//a.example/x.png"), None);
        assert_eq!(safe_https_url(&format!("https://a.example/{}", "a".repeat(600))), None);
    }

    #[test]
    fn github_identity_is_the_numeric_id() {
        let p = map_github(&json!({"id": 583231, "login": "octocat", "name": "The Octocat", "avatar_url": "https://a.example/o.png"}))
            .unwrap();
        assert_eq!((p.subject.as_str(), p.username.as_str(), p.display_name.as_str()), ("583231", "octocat", "The Octocat"));
        assert_eq!(p.avatar_url.as_deref(), Some("https://a.example/o.png"));
        // No name: falls back to the login. No numeric id: rejected, never keyed by login.
        assert_eq!(map_github(&json!({"id": 5, "login": "x", "name": null})).unwrap().display_name, "x");
        assert_eq!(map_github(&json!({"login": "octocat"})), None);
        assert_eq!(map_github(&json!({"id": "octocat", "login": "octocat"})), None);
        assert_eq!(map_github(&json!({"id": 0})), None);
    }

    #[test]
    fn google_identity_is_the_sub() {
        let p = map_google(&json!({"sub": "1100", "name": "Gina G", "picture": "https://lh3.googleusercontent.com/a"})).unwrap();
        assert_eq!((p.subject.as_str(), p.display_name.as_str()), ("1100", "Gina G"));
        assert_eq!(map_google(&json!({"name": "no sub"})), None);
        assert_eq!(map_google(&json!({"sub": ""})), None);
        assert_eq!(map_google(&json!({"sub": "has space"})), None);
        assert_eq!(map_google(&json!({"sub": "1", "picture": "http://x/y"})).unwrap().avatar_url, None);
    }

    #[test]
    fn discord_ids_must_be_numeric() {
        let p = map_discord(&json!({"id": "1234567890", "username": "alice", "global_name": "Alice", "avatar": "abc123"})).unwrap();
        assert_eq!(p.subject, "1234567890");
        assert_eq!(p.avatar_url.as_deref(), Some("https://cdn.discordapp.com/avatars/1234567890/abc123.png"));
        // A non-numeric id could otherwise impersonate a namespaced key such as "github:1".
        assert_eq!(map_discord(&json!({"id": "github:1", "username": "evil"})), None);
        assert_eq!(map_discord(&json!({"id": "", "username": "x"})), None);
        assert_eq!(map_discord(&json!({"id": "1", "avatar": "../x"})).unwrap().avatar_url, None);
    }

    #[test]
    fn urls_are_percent_encoded() {
        assert_eq!(
            build_url("https://p.example/auth", &[("scope", "openid profile"), ("a", "b&c")]),
            "https://p.example/auth?scope=openid%20profile&a=b%26c"
        );
        assert_eq!(build_url("https://p.example/auth?x=1", &[("a", "b")]), "https://p.example/auth?x=1&a=b");
    }
}
