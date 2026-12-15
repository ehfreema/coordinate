//! Optional Discord OAuth2 login + bot-install flow for the Public Relay.

use std::sync::Arc;

use axum::extract::{Query, State};
use axum::http::header::{COOKIE, LOCATION, SET_COOKIE};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::auth::{generate_peer_secret, hash_secret};
use crate::http::{json_error, AppState};
use crate::store::{now_ms, OAuthSessionRow, Store};

pub const COOKIE_NAME: &str = "coordinate_session";
const SESSION_TTL_MS: i64 = 30 * 24 * 60 * 60 * 1000;
const STATE_TTL_MS: i64 = 10 * 60 * 1000;
const BOT_PERMISSIONS: &str = "536995920";

fn pct(value: &str) -> String {
    url::form_urlencoded::byte_serialize(value.as_bytes()).collect::<String>().replace('+', "%20")
}

fn redirect(location: &str) -> Response {
    match HeaderValue::from_str(location) {
        Ok(v) => (StatusCode::FOUND, [(LOCATION, v)]).into_response(),
        Err(_) => json_error(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error"),
    }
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

fn session_cookie(value: &str, max_age: i64, secure: bool) -> String {
    format!(
        "{COOKIE_NAME}={value}; HttpOnly; SameSite=Lax; Path=/; Max-Age={max_age}{}",
        if secure { "; Secure" } else { "" }
    )
}

fn with_cookie(mut response: Response, cookie: &str) -> Response {
    if let Ok(v) = HeaderValue::from_str(cookie) {
        response.headers_mut().append(SET_COOKIE, v);
    }
    response
}

fn cookie_token(headers: &HeaderMap) -> Option<String> {
    headers
        .get_all(COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .filter_map(|pair| pair.trim().split_once('='))
        .find(|(name, value)| *name == COOKIE_NAME && !value.is_empty())
        .map(|(_, value)| value.to_string())
}

/// The non-expired OAuth session identified by the `coordinate_session` cookie, if any.
pub fn current_oauth_session(headers: &HeaderMap, store: &Store) -> Option<OAuthSessionRow> {
    let token = cookie_token(headers)?;
    store.get_oauth_session(&hash_secret(&token), now_ms()).ok().flatten()
}

/// The URL Discord sends the browser back to.
fn redirect_uri(state: &AppState, headers: &HeaderMap) -> String {
    if let Some(uri) = &state.config.discord_oauth_redirect_uri {
        return uri.clone();
    }
    let path = "/auth/discord/callback";
    if let Some(public) = state.config.public_url.as_deref() {
        let public = public.trim();
        let lower = public.to_ascii_lowercase();
        let base = if lower.starts_with("wss://") {
            format!("https://{}", &public["wss://".len()..])
        } else if lower.starts_with("ws://") {
            format!("http://{}", &public["ws://".len()..])
        } else {
            public.to_string()
        };
        let base = base.trim_end_matches('/');
        let base = base.strip_suffix("/link").unwrap_or(base);
        return format!("{base}{path}");
    }
    let proto = if is_https(headers, state) { "https" } else { "http" };
    let host = headers
        .get("host")
        .and_then(|v| v.to_str().ok())
        .filter(|h| h.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':' | '[' | ']')))
        .unwrap_or("localhost");
    format!("{proto}://{host}{path}")
}

fn api_base(state: &AppState) -> &str {
    state.discord_api_base.trim_end_matches('/')
}

fn not_configured() -> Response {
    json_error(StatusCode::SERVICE_UNAVAILABLE, "Discord OAuth is not configured")
}

fn new_state(state: &AppState, kind: &str, workspace_id: Option<&str>) -> Result<String, Response> {
    let token = generate_peer_secret();
    let now = now_ms();
    let _ = state.store.purge_expired_oauth_states(now);
    state
        .store
        .create_oauth_state(&token, kind, workspace_id, now + STATE_TTL_MS)
        .map_err(|e| {
            tracing::error!("create_oauth_state: {e}");
            json_error(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
        })?;
    Ok(token)
}

// ----------------------------------------------------------------- routes

/// `GET /auth/discord`
pub async fn login(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if !state.config.oauth_enabled() {
        return not_configured();
    }
    let token = match new_state(&state, "login", None) {
        Ok(t) => t,
        Err(r) => return r,
    };
    let client_id = state.config.discord_client_id.as_deref().unwrap_or_default();
    redirect(&format!(
        "{}/oauth2/authorize?client_id={}&response_type=code&redirect_uri={}&scope=identify&state={}",
        api_base(&state),
        pct(client_id),
        pct(&redirect_uri(&state, &headers)),
        pct(&token),
    ))
}

#[derive(Deserialize)]
pub struct BotQuery {
    #[serde(rename = "workspaceId")]
    workspace_id: Option<String>,
}

/// `GET /auth/discord/bot?workspaceId=...`
pub async fn bot_install(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<BotQuery>,
) -> Response {
    if !state.config.oauth_enabled() {
        return not_configured();
    }
    let Some(session) = current_oauth_session(&headers, &state.store) else {
        return json_error(StatusCode::UNAUTHORIZED, "Sign in with Discord first");
    };
    let Some(workspace_id) = query.workspace_id.filter(|w| !w.is_empty()) else {
        return json_error(StatusCode::BAD_REQUEST, "workspaceId is required");
    };
    if !owns_workspace(&state.store, &session, &workspace_id) {
        return json_error(StatusCode::FORBIDDEN, "You do not own this workspace");
    }
    let token = match new_state(&state, "bot", Some(&workspace_id)) {
        Ok(t) => t,
        Err(r) => return r,
    };
    let client_id = state.config.discord_client_id.as_deref().unwrap_or_default();
    redirect(&format!(
        "{}/oauth2/authorize?client_id={}&response_type=code&scope=bot%20applications.commands&permissions={BOT_PERMISSIONS}&redirect_uri={}&state={}",
        api_base(&state),
        pct(client_id),
        pct(&redirect_uri(&state, &headers)),
        pct(&token),
    ))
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
}

/// `GET /auth/discord/callback?code=...&state=...&guild_id=...`
pub async fn callback(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<CallbackQuery>,
) -> Response {
    if !state.config.oauth_enabled() {
        return not_configured();
    }
    let Some(state_token) = query.state.as_deref().filter(|s| !s.is_empty()) else {
        return json_error(StatusCode::BAD_REQUEST, "Invalid or expired state");
    };
    let row = match state.store.consume_oauth_state(state_token, now_ms()) {
        Ok(Some(row)) => row,
        Ok(None) => return json_error(StatusCode::BAD_REQUEST, "Invalid or expired state"),
        Err(e) => {
            tracing::error!("consume_oauth_state: {e}");
            return json_error(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error");
        }
    };
    if query.error.is_some() {
        // The user declined on Discord's consent screen.
        return redirect("/");
    }

    if row.kind == "bot" {
        let (Some(workspace_id), Some(guild_id)) = (row.workspace_id.as_deref(), query.guild_id.as_deref()) else {
            return json_error(StatusCode::BAD_REQUEST, "Missing guild_id");
        };
        // Only the workspace owner may bind a guild, even with a valid state.
        let Some(session) = current_oauth_session(&headers, &state.store) else {
            return json_error(StatusCode::UNAUTHORIZED, "Sign in with Discord first");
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
                json_error(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
            }
        };
    }

    if row.kind != "login" {
        return json_error(StatusCode::BAD_REQUEST, "Invalid or expired state");
    }
    let Some(code) = query.code.as_deref().filter(|c| !c.is_empty()) else {
        return json_error(StatusCode::BAD_REQUEST, "Missing code");
    };

    let user = match exchange_code(&state, &headers, code).await {
        Ok(u) => u,
        Err(message) => {
            tracing::warn!("discord login failed: {message}");
            return json_error(StatusCode::BAD_GATEWAY, "Discord login failed");
        }
    };

    let token = generate_peer_secret();
    let display_name = user.global_name.clone().unwrap_or_else(|| user.username.clone());
    if let Err(e) = state.store.create_oauth_session(
        &hash_secret(&token),
        &user.id,
        &user.username,
        &display_name,
        user.avatar.as_deref(),
        now_ms() + SESSION_TTL_MS,
    ) {
        tracing::error!("create_oauth_session: {e}");
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error");
    }
    state.store.audit(&user.id, "auth:discord-login", Some(&user.username));
    let secure = is_https(&headers, &state);
    with_cookie(redirect("/"), &session_cookie(&token, SESSION_TTL_MS / 1000, secure))
}

struct DiscordUser {
    id: String,
    username: String,
    global_name: Option<String>,
    avatar: Option<String>,
}

async fn exchange_code(state: &AppState, headers: &HeaderMap, code: &str) -> Result<DiscordUser, String> {
    let base = api_base(state);
    let client_id = state.config.discord_client_id.clone().unwrap_or_default();
    let client_secret = state.config.discord_client_secret.clone().unwrap_or_default();
    let redirect = redirect_uri(state, headers);

    let token_res = state
        .http_client
        .post(format!("{base}/api/v10/oauth2/token"))
        .form(&[
            ("client_id", client_id.as_str()),
            ("client_secret", client_secret.as_str()),
            ("grant_type", "authorization_code"),
            ("code", code),
            ("redirect_uri", redirect.as_str()),
        ])
        .send()
        .await
        .map_err(|e| format!("token request: {e}"))?;
    if !token_res.status().is_success() {
        return Err(format!("token endpoint returned {}", token_res.status()));
    }
    let token_body: Value = token_res.json().await.map_err(|e| format!("token body: {e}"))?;
    let access_token = token_body
        .get("access_token")
        .and_then(Value::as_str)
        .ok_or_else(|| "token response has no access_token".to_string())?;

    let me_res = state
        .http_client
        .get(format!("{base}/api/v10/users/@me"))
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|e| format!("user request: {e}"))?;
    if !me_res.status().is_success() {
        return Err(format!("user endpoint returned {}", me_res.status()));
    }
    let me: Value = me_res.json().await.map_err(|e| format!("user body: {e}"))?;
    let text = |key: &str| me.get(key).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
    let id = text("id").ok_or_else(|| "user response has no id".to_string())?;
    Ok(DiscordUser {
        username: text("username").unwrap_or_else(|| id.clone()),
        global_name: text("global_name"),
        avatar: text("avatar"),
        id,
    })
}

/// `GET /auth/me`
pub async fn me(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let oauth_enabled = state.config.oauth_enabled();
    let Some(session) = current_oauth_session(&headers, &state.store) else {
        return Json(json!({ "authenticated": false, "oauthEnabled": oauth_enabled })).into_response();
    };
    let workspaces = state
        .store
        .list_workspaces_for_owner(&session.discord_user_id)
        .unwrap_or_default()
        .into_iter()
        .map(|w| {
            json!({
                "workspaceId": w.workspace_id,
                "name": w.name,
                "discordGuildId": w.discord_guild_id,
                "createdAt": w.created_at,
            })
        })
        .collect::<Vec<_>>();
    Json(json!({
        "authenticated": true,
        "oauthEnabled": oauth_enabled,
        "user": {
            "id": session.discord_user_id,
            "username": session.username,
            "displayName": session.display_name,
            "avatar": session.avatar,
        },
        "workspaces": workspaces,
    }))
    .into_response()
}

/// `POST /auth/logout`
pub async fn logout(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if let Some(token) = cookie_token(&headers) {
        let _ = state.store.delete_oauth_session(&hash_secret(&token));
    }
    let secure = is_https(&headers, &state);
    with_cookie(Json(json!({ "ok": true })).into_response(), &session_cookie("", 0, secure))
}
