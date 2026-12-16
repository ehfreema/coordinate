//! GitHub App mode: workspaces are GitHub repositories and access follows repository visibility.
//!
//! * **Login sync** ([`sync_user`]): right after the GitHub token exchange the user's access token
//!   lists the installations and repositories of this App that the user can reach. That set is
//!   authoritative: one workspace (`gh_<repo id>`) per repository and one membership per user. The
//!   token is used for that and then dropped, never stored.
//! * **Refresh**: there is no stored user token, so "Refresh" and the App's Setup URL send the
//!   browser through `GET /auth/github` again; for an already authorised user GitHub redirects
//!   straight back and the login sync runs with a fresh token.
//! * **Revocation** ([`recheck`]): memberships are re-verified through the App itself (an
//!   installation token minted from a signed App JWT) whenever they are older than [`FRESH_MS`],
//!   on peer hello, on mint, and from a background sweep. Losing access revokes the user's peers and
//!   closes their live sockets. GitHub being unreachable keeps access for [`GRACE_MS`] past the last
//!   confirmation, then fails closed. Only an explicit "not a collaborator" answer revokes at once;
//!   a vanished installation or repository is refused immediately but only revoked permanently when
//!   it is still gone [`GONE_CONFIRM_MS`] later, so a suspension or reinstall can be undone by a sync.
//!
//! Users are identified by numeric GitHub id only (`github:<id>`) and repositories by numeric id
//! (`/repositories/{id}/...`); logins and `owner/repo` names are mutable, so they are looked up or
//! used for display only.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::http::header::{ACCEPT, USER_AGENT};
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use futures_util::stream::{self, StreamExt};
use ring::rand::SystemRandom;
use ring::signature::{RsaKeyPair, RSA_PKCS1_SHA256};
use serde_json::{json, Value};
use tokio::sync::Semaphore;

use crate::config::GithubAppConfig;
use crate::http::AppState;
use crate::store::{now_ms, PeerRow, RepoGrant, WorkspaceRow};
use crate::wire::codes;

/// A membership confirmed within this window is trusted without asking GitHub.
pub const FRESH_MS: i64 = 15 * 60 * 1000;
/// With GitHub unreachable, access lasts this long past the last confirmation.
pub const GRACE_MS: i64 = 60 * 60 * 1000;
/// How often the background sweep runs.
pub const SWEEP_INTERVAL: Duration = Duration::from_secs(15 * 60);
/// The sweep re-verifies members last confirmed longer ago than this.
pub const SWEEP_STALE_MS: i64 = 10 * 60 * 1000;
/// Time budget of one sweep tick; whatever is left stays stale for the next tick.
pub const SWEEP_BUDGET: Duration = Duration::from_secs(60);
/// Stale members considered per sweep tick (a snapshot, processed connected-first).
const SWEEP_SNAPSHOT: usize = 5000;
const SWEEP_CONCURRENCY: usize = 4;
/// A member whose last check did not conclude (GitHub error, vanished installation) is not retried by
/// the sweep for this long, so unresolvable members cannot starve the rest.
pub const SWEEP_BACKOFF_MS: i64 = 10 * 60 * 1000;
/// A vanished installation or repository is revoked for good only once it is seen gone twice, this far apart.
pub const GONE_CONFIRM_MS: i64 = 5 * 60 * 1000;
/// Repositories (workspaces) one account may self-provision per sync; a larger listing is applied up to
/// the cap but never removes memberships.
pub const MAX_REPOS_PER_SYNC: usize = 200;
/// Stale memberships re-verified per `/auth/me`; the rest stay hidden until checked.
const ME_RECHECK_LIMIT: usize = 10;
/// How long a check waits for a verification slot before treating GitHub as unreachable.
const CHECK_WAIT: Duration = Duration::from_secs(10);
const PER_PAGE: usize = 100;
const MAX_INSTALLATION_PAGES: usize = 5;
const MAX_REPO_PAGES_PER_INSTALLATION: usize = 5;
/// Whole-sync deadline; a sync that overruns changes nothing.
pub const SYNC_DEADLINE: Duration = Duration::from_secs(30);
/// Outstanding GitHub verification flows.
const MAX_CONCURRENT_CHECKS: usize = 8;
/// An installation token is dropped from the cache this long before it expires.
const TOKEN_REFRESH_MARGIN_MS: i64 = 5 * 60 * 1000;
/// Installation tokens last an hour; never trust a longer `expires_at`.
const TOKEN_MAX_LIFETIME_MS: i64 = 60 * 60 * 1000;
const MAX_CACHED_TOKENS: usize = 1000;
const API_TIMEOUT: Duration = Duration::from_secs(10);
/// Upper bound for one GitHub API response (a page of 100 repositories is well under it).
const MAX_API_BODY: usize = 4 * 1024 * 1024;
/// JWT validity: issued 60 s in the past (clock drift), valid 9 minutes (GitHub allows 10).
const JWT_BACKDATE_SECS: i64 = 60;
const JWT_LIFETIME_SECS: i64 = 9 * 60;
const USER_AGENT_VALUE: &str = concat!("coordinate-server/", env!("CARGO_PKG_VERSION"));

// ------------------------------------------------------------------- key

/// RSA private key of the GitHub App. Never printed, logged or compared by value.
#[derive(Clone)]
pub struct AppKey(Arc<RsaKeyPair>);

impl std::fmt::Debug for AppKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("AppKey(<redacted>)")
    }
}

impl PartialEq for AppKey {
    fn eq(&self, other: &Self) -> bool {
        self.public_key_der() == other.public_key_der()
    }
}

impl Eq for AppKey {}

impl AppKey {
    /// RSASSA-PKCS1-v1_5 with SHA-256 (JWT `RS256`).
    pub fn sign(&self, message: &[u8]) -> Result<Vec<u8>, String> {
        let mut signature = vec![0u8; self.0.public().modulus_len()];
        self.0
            .sign(&RSA_PKCS1_SHA256, &SystemRandom::new(), message, &mut signature)
            .map_err(|_| "signing failed".to_string())?;
        Ok(signature)
    }

    /// PKCS#1 `RSAPublicKey` DER of the matching public key.
    pub fn public_key_der(&self) -> &[u8] {
        self.0.public().as_ref()
    }
}

/// Parses a PEM private key: PKCS#1 (`BEGIN RSA PRIVATE KEY`, what GitHub issues) or unencrypted
/// PKCS#8 (`BEGIN PRIVATE KEY`). Literal `\n` escapes (single-line env values) and surrounding quotes
/// are accepted. Errors never include key material.
pub fn parse_private_key(raw: &str) -> Result<AppKey, String> {
    let text = raw.trim().trim_matches(|c| c == '"' || c == '\'').replace("\\n", "\n").replace('\r', "");
    let text = text.trim();
    let rest = text.strip_prefix("-----BEGIN ").ok_or("not a PEM block")?;
    let (label, rest) = rest.split_once("-----").ok_or("malformed PEM header")?;
    let end = format!("-----END {label}-----");
    let body = rest.strip_suffix(end.as_str()).ok_or("malformed PEM footer")?;
    let body: String = body.chars().filter(|c| !c.is_whitespace()).collect();
    let der = STANDARD.decode(body).map_err(|_| "PEM body is not valid base64")?;
    let pair = match label {
        "RSA PRIVATE KEY" => RsaKeyPair::from_der(&der),
        "PRIVATE KEY" => RsaKeyPair::from_pkcs8(&der),
        "ENCRYPTED PRIVATE KEY" => return Err("encrypted keys are not supported".to_string()),
        _ => return Err("expected an RSA private key (PKCS#1 or PKCS#8 PEM)".to_string()),
    };
    // ring accepts RSA keys of 2048 bits and up, which is what GitHub issues.
    pair.map(|p| AppKey(Arc::new(p))).map_err(|_| "not a usable RSA private key (2048 bits or more)".to_string())
}

/// Signed App JWT (`RS256`): `iss` = App ID, `iat` 60 s in the past, `exp` 9 minutes ahead.
pub fn app_jwt(app: &GithubAppConfig, now_secs: i64) -> Result<String, String> {
    let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"RS256","typ":"JWT"}"#);
    let claims = json!({
        "iat": now_secs - JWT_BACKDATE_SECS,
        "exp": now_secs + JWT_LIFETIME_SECS,
        "iss": app.app_id,
    });
    let signing_input = format!("{header}.{}", URL_SAFE_NO_PAD.encode(claims.to_string()));
    let signature = app.key.sign(signing_input.as_bytes())?;
    Ok(format!("{signing_input}.{}", URL_SAFE_NO_PAD.encode(signature)))
}

// --------------------------------------------------------------- runtime

struct CachedToken {
    token: String,
    usable_until_ms: i64,
}

/// Cache key: installation and, for least-privilege tokens, the single repository they are scoped to.
type TokenKey = (i64, Option<i64>);

/// In-memory GitHub state: the installation-token cache, the verification concurrency bound and the
/// record of vanished workspaces awaiting a second confirmation.
pub struct GithubRuntime {
    tokens: Mutex<HashMap<TokenKey, CachedToken>>,
    /// Verification slots shared by hello, mint, `/auth/me` and the sweep.
    pub checks: Semaphore,
    /// Longest a check waits for a slot (shortened by tests).
    pub check_wait: Duration,
    /// Workspace id -> when it was first seen gone (installation or repository vanished).
    pub gone_since: Mutex<HashMap<String, i64>>,
}

impl Default for GithubRuntime {
    fn default() -> Self {
        Self {
            tokens: Mutex::new(HashMap::new()),
            checks: Semaphore::new(MAX_CONCURRENT_CHECKS),
            check_wait: CHECK_WAIT,
            gone_since: Mutex::new(HashMap::new()),
        }
    }
}

impl GithubRuntime {
    fn cached_token(&self, key: TokenKey, now: i64) -> Option<String> {
        let tokens = self.tokens.lock().unwrap_or_else(|e| e.into_inner());
        tokens.get(&key).filter(|t| t.usable_until_ms > now).map(|t| t.token.clone())
    }

    fn cache_token(&self, key: TokenKey, token: String, usable_until_ms: i64, now: i64) {
        let mut tokens = self.tokens.lock().unwrap_or_else(|e| e.into_inner());
        if tokens.len() >= MAX_CACHED_TOKENS {
            tokens.retain(|_, t| t.usable_until_ms > now);
            if tokens.len() >= MAX_CACHED_TOKENS {
                tokens.clear();
            }
        }
        tokens.insert(key, CachedToken { token, usable_until_ms });
    }

    fn forget_token(&self, key: TokenKey) {
        self.tokens.lock().unwrap_or_else(|e| e.into_inner()).remove(&key);
    }

    /// Notes that `workspace_id` is gone; true once it has been gone for [`GONE_CONFIRM_MS`].
    fn confirm_gone(&self, workspace_id: &str, now: i64) -> bool {
        let mut gone = self.gone_since.lock().unwrap_or_else(|e| e.into_inner());
        if gone.len() >= MAX_CACHED_TOKENS {
            gone.clear();
        }
        let first = *gone.entry(workspace_id.to_string()).or_insert(now);
        now - first >= GONE_CONFIRM_MS
    }

    fn clear_gone(&self, workspace_id: &str) {
        self.gone_since.lock().unwrap_or_else(|e| e.into_inner()).remove(workspace_id);
    }
}

// ------------------------------------------------------------- GitHub API

struct Reply {
    status: u16,
    body: Value,
    /// Rate limited (primary or secondary): a 403/429 that says nothing about the user's access.
    throttled: bool,
}

/// One GitHub API call. Transport failures are logged without URL or credentials and become `Err`.
async fn call(
    state: &AppState,
    method: reqwest::Method,
    path: &str,
    bearer: &str,
    body: Option<&Value>,
) -> Result<Reply, ()> {
    let url = format!("{}{path}", state.github_api_base.trim_end_matches('/'));
    let mut request = state
        .http_client
        .request(method, &url)
        .timeout(API_TIMEOUT)
        .header(ACCEPT, "application/vnd.github+json")
        .header(USER_AGENT, USER_AGENT_VALUE)
        .header("X-GitHub-Api-Version", "2022-11-28")
        .bearer_auth(bearer);
    if let Some(body) = body {
        request = request.json(body);
    }
    let mut res = request
        .send()
        .await
        .map_err(|e| tracing::warn!("github api request failed: {}", e.without_url()))?;
    let throttled = res.headers().contains_key("retry-after")
        || res.headers().get("x-ratelimit-remaining").and_then(|v| v.to_str().ok()).is_some_and(|v| v.trim() == "0");
    let status = res.status().as_u16();
    if res.content_length().is_some_and(|len| len > MAX_API_BODY as u64) {
        tracing::warn!("github api response too large");
        return Err(());
    }
    let mut body = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|e| tracing::warn!("github api body: {}", e.without_url()))? {
        if body.len() + chunk.len() > MAX_API_BODY {
            tracing::warn!("github api response too large");
            return Err(());
        }
        body.extend_from_slice(&chunk);
    }
    Ok(Reply { status, body: serde_json::from_slice(&body).unwrap_or(Value::Null), throttled })
}

/// `owner/repo` as GitHub names them; safe to put in a URL path.
pub fn valid_full_name(full_name: &str) -> bool {
    let segment = |s: &str| {
        !s.is_empty()
            && s.len() <= 100
            && s != "."
            && s != ".."
            && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    };
    full_name.split_once('/').is_some_and(|(owner, repo)| segment(owner) && segment(repo))
}

/// GitHub logins: letters, digits and `-`; Enterprise Managed User logins also carry `_` (`octocat_acme`).
fn valid_login(login: &str) -> bool {
    !login.is_empty()
        && login.len() <= 64
        && login.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn id_of(v: &Value, key: &str) -> Option<i64> {
    v.get(key).and_then(Value::as_i64).filter(|id| *id > 0)
}

/// Highest repository permission in a GitHub `permissions` object (`pull` when none is set).
fn highest_permission(permissions: Option<&Value>) -> &'static str {
    let on = |key: &str| permissions.and_then(|p| p.get(key)).and_then(Value::as_bool).unwrap_or(false);
    ["admin", "maintain", "push", "triage"].into_iter().find(|p| on(p)).unwrap_or("pull")
}

/// `2026-12-15T10:00:00Z` to epoch milliseconds.
fn parse_github_time(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    if b.len() != 20 || b[4] != b'-' || b[7] != b'-' || b[10] != b'T' || b[13] != b':' || b[16] != b':' || b[19] != b'Z' {
        return None;
    }
    let num = |from: usize, to: usize| s.get(from..to)?.parse::<i64>().ok();
    let (y, m, d) = (num(0, 4)?, num(5, 7)?, num(8, 10)?);
    let (hh, mm, ss) = (num(11, 13)?, num(14, 16)?, num(17, 19)?);
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) || hh > 23 || mm > 59 || ss > 60 {
        return None;
    }
    // Days from civil (Howard Hinnant).
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(((days * 24 + hh) * 60 + mm) * 60_000 + ss * 1000)
}

// ------------------------------------------------------------ login sync

/// On the last page we are willing to fetch: does the listing say there is more? Unknown counts as more.
fn more_than_fetched(body: &Value, pages_fetched: usize) -> bool {
    body.get("total_count").and_then(Value::as_u64).is_none_or(|total| total > (pages_fetched * PER_PAGE) as u64)
}

/// Outcome of one login sync.
#[derive(Debug, PartialEq, Eq)]
pub struct SyncReport {
    pub repos: usize,
    pub removed: usize,
    /// `false` when a cap was hit: nothing was removed because the listing is partial.
    pub complete: bool,
}

/// Replaces `user_id`'s GitHub memberships with the repositories `user_token` can reach through this
/// App. A listing that cannot be fetched in full (a failing installation, a cap) is applied for what
/// it contains but never removes anything, so a bad response cannot revoke. Only a failure of the
/// first installations request aborts the sync.
pub async fn sync_user(state: &AppState, user_id: &str, user_token: &str) -> Result<SyncReport, String> {
    let app = state.config.github_app.as_ref().ok_or("GitHub App mode is off")?;
    let mut complete = true;

    let mut installations: Vec<i64> = Vec::new();
    for page in 1..=MAX_INSTALLATION_PAGES {
        let path = format!("/user/installations?per_page={PER_PAGE}&page={page}");
        let reply = match call(state, reqwest::Method::GET, &path, user_token, None).await {
            Ok(reply) if reply.status == 200 => reply,
            Ok(reply) if page == 1 => return Err(format!("installations returned {}", reply.status)),
            Err(()) if page == 1 => return Err("installations request failed".to_string()),
            _ => {
                complete = false;
                break;
            }
        };
        let Some(items) = reply.body.get("installations").and_then(Value::as_array) else {
            if page == 1 {
                return Err("malformed installations".to_string());
            }
            complete = false;
            break;
        };
        for item in items {
            let Some(id) = id_of(item, "id") else { continue };
            // Only this App's installations count (the listing is already scoped to the token's App).
            let foreign = item.get("app_id").is_some_and(|a| {
                a.as_u64().map(|n| n.to_string()).or_else(|| a.as_str().map(str::to_string)).as_deref()
                    != Some(app.app_id.as_str())
            });
            if !foreign && !installations.contains(&id) {
                installations.push(id);
            }
        }
        if items.len() < PER_PAGE {
            break;
        }
        if page == MAX_INSTALLATION_PAGES && more_than_fetched(&reply.body, page) {
            complete = false;
        }
    }

    let mut grants: Vec<RepoGrant> = Vec::new();
    let mut seen: HashSet<i64> = HashSet::new();
    'installations: for installation_id in installations {
        for page in 1..=MAX_REPO_PAGES_PER_INSTALLATION {
            let path = format!("/user/installations/{installation_id}/repositories?per_page={PER_PAGE}&page={page}");
            let reply = match call(state, reqwest::Method::GET, &path, user_token, None).await {
                Ok(reply) if reply.status == 200 => reply,
                other => {
                    // One failing installation (suspended, erroring) must not take the others down.
                    tracing::warn!(
                        "repositories of installation {installation_id} not listed ({})",
                        other.map_or_else(|()| "request failed".to_string(), |r| r.status.to_string())
                    );
                    complete = false;
                    continue 'installations;
                }
            };
            let Some(repos) = reply.body.get("repositories").and_then(Value::as_array) else {
                complete = false;
                continue 'installations;
            };
            for repo in repos {
                let (Some(repo_id), Some(full_name)) =
                    (id_of(repo, "id"), repo.get("full_name").and_then(Value::as_str).filter(|n| valid_full_name(n)))
                else {
                    continue;
                };
                if !seen.insert(repo_id) {
                    continue;
                }
                if grants.len() >= MAX_REPOS_PER_SYNC {
                    complete = false;
                    break 'installations;
                }
                grants.push(RepoGrant {
                    repo_id,
                    installation_id,
                    full_name: full_name.to_string(),
                    permission: highest_permission(repo.get("permissions")).to_string(),
                });
            }
            if repos.len() < PER_PAGE {
                break;
            }
            if page == MAX_REPO_PAGES_PER_INSTALLATION && more_than_fetched(&reply.body, page) {
                complete = false;
            }
        }
    }

    discover_collaborator_grants(state, user_id, &mut grants, &seen, &mut complete).await;

    let outcome = state.store.sync_github_memberships(user_id, &grants, complete).map_err(|e| format!("store: {e}"))?;
    state.board.kick_peers(&outcome.revoked_instances, codes::ACCESS_REVOKED, "Repository access removed");
    for workspace_id in &outcome.removed_workspaces {
        state.store.audit(user_id, "github:member-removed", Some(workspace_id));
    }
    Ok(SyncReport { repos: grants.len(), removed: outcome.removed_workspaces.len(), complete })
}

/// Re-verifies known GitHub workspaces the installer's own listing cannot surface.
///
/// `/user/installations` only returns installations on accounts the user owns or
/// administers, so a private repo owned by someone else — where the user is merely
/// a collaborator — is invisible there even when the App is installed on it. For
/// every known workspace not already granted, ask GitHub (through that repo's
/// installation token) whether this user is a collaborator; a Member verdict
/// becomes a grant. Unknown/Gone verdicts never add or revoke anything here, and
/// any discovery failure makes the listing incomplete so nothing is removed.
async fn discover_collaborator_grants(
    state: &AppState,
    user_id: &str,
    grants: &mut Vec<RepoGrant>,
    seen: &HashSet<i64>,
    complete: &mut bool,
) {
    let Ok(known) = state.store.list_known_github_workspaces() else {
        *complete = false;
        return;
    };
    if user_id.strip_prefix("github:").and_then(|n| n.parse::<u64>().ok()).is_none() {
        return;
    }
    let _permit = match tokio::time::timeout(state.github.check_wait, state.github.checks.acquire()).await {
        Ok(Ok(permit)) => permit,
        _ => {
            *complete = false;
            return;
        }
    };
    for workspace in known {
        let Some(repo_id) = workspace.github_repo_id else { continue };
        if seen.contains(&repo_id) || grants.len() >= MAX_REPOS_PER_SYNC {
            continue;
        }
        match verify_member(state, &workspace, user_id).await {
            Verdict::Member(permission) => {
                let Some(full_name) = workspace.github_full_name.clone() else { continue };
                let Some(installation_id) = workspace.github_installation_id else { continue };
                grants.push(RepoGrant { repo_id, installation_id, full_name, permission });
            }
            Verdict::Denied => {}
            Verdict::WorkspaceGone | Verdict::Unknown => {
                *complete = false;
            }
        }
    }
}

// ------------------------------------------------------- installation token

enum TokenError {
    /// The installation is gone, suspended, or no longer covers the repository.
    Gone,
    /// GitHub (or our JWT) failed for a reason that says nothing about access.
    Unavailable,
}

/// A least-privilege token (`metadata: read`, scoped to `repo_id` when given), cached until five
/// minutes before it expires. `fresh` skips the cache.
async fn installation_token(
    state: &AppState,
    installation_id: i64,
    repo_id: Option<i64>,
    fresh: bool,
) -> Result<String, TokenError> {
    let now = now_ms();
    let key = (installation_id, repo_id);
    if !fresh {
        if let Some(token) = state.github.cached_token(key, now) {
            return Ok(token);
        }
    }
    let app = state.config.github_app.as_ref().ok_or(TokenError::Unavailable)?;
    let jwt = app_jwt(app, now / 1000).map_err(|e| {
        tracing::error!("app jwt: {e}");
        TokenError::Unavailable
    })?;
    let mut request = json!({ "permissions": { "metadata": "read" } });
    if let Some(repo_id) = repo_id {
        request["repository_ids"] = json!([repo_id]);
    }
    let reply = call(
        state,
        reqwest::Method::POST,
        &format!("/app/installations/{installation_id}/access_tokens"),
        &jwt,
        Some(&request),
    )
    .await
    .map_err(|_| TokenError::Unavailable)?;
    match reply.status {
        200 | 201 => {
            let token = reply
                .body
                .get("token")
                .and_then(Value::as_str)
                .filter(|t| !t.is_empty() && t.len() <= 4096)
                .ok_or(TokenError::Unavailable)?
                .to_string();
            let expires = reply
                .body
                .get("expires_at")
                .and_then(Value::as_str)
                .and_then(parse_github_time)
                .unwrap_or(now + TOKEN_MAX_LIFETIME_MS)
                .min(now + TOKEN_MAX_LIFETIME_MS);
            let usable_until = expires - TOKEN_REFRESH_MARGIN_MS;
            if usable_until > now {
                state.github.cache_token(key, token.clone(), usable_until, now);
            }
            Ok(token)
        }
        // Gone, uninstalled, or the repository is not (or no longer) part of the installation (422).
        404 | 410 | 422 => {
            state.github.forget_token(key);
            Err(TokenError::Gone)
        }
        // Suspended, or blocked (IP allow list, abuse limits): refuse for now, which `recheck` does
        // without revoking anything for good.
        403 if !reply.throttled => {
            state.github.forget_token(key);
            Err(TokenError::Gone)
        }
        status => {
            tracing::warn!("installation token request returned {status}");
            Err(TokenError::Unavailable)
        }
    }
}

// ------------------------------------------------------------ verification

/// What GitHub says about one user's access to one workspace.
#[derive(Debug, PartialEq, Eq)]
pub enum Verdict {
    /// Has access, with this permission.
    Member(String),
    /// GitHub says explicitly that the user has no access (not a collaborator, or deleted).
    Denied,
    /// The installation or repository cannot be reached through the App right now. Not conclusive
    /// about any user: see [`GONE_CONFIRM_MS`].
    WorkspaceGone,
    /// Could not tell (network, 5xx, rate limit, forbidden).
    Unknown,
}

enum Step {
    Done(Verdict),
    /// The installation token was rejected; mint a new one.
    Unauthorized,
}

/// Maps a collaborator-permission response to a permission; `Some(None)` means "no access".
fn parse_collaborator_permission(body: &Value, user_id: u64) -> Option<Option<&'static str>> {
    // A different user behind the login (a rename raced the lookup): cannot conclude anything.
    if body.get("user").and_then(|u| u.get("id")).and_then(Value::as_u64).is_some_and(|id| id != user_id) {
        return None;
    }
    let legacy = body.get("permission").and_then(Value::as_str)?;
    if legacy == "none" {
        return Some(None);
    }
    let from_role = |role: &str| match role {
        "admin" => Some("admin"),
        "maintain" => Some("maintain"),
        "write" | "push" => Some("push"),
        "triage" => Some("triage"),
        "read" | "pull" => Some("pull"),
        _ => None,
    };
    // `role_name` is the precise role; a custom role falls back to the legacy base permission.
    let permission = body.get("role_name").and_then(Value::as_str).and_then(from_role).or_else(|| from_role(legacy))?;
    Some(Some(permission))
}

async fn verify_with_token(state: &AppState, token: &str, user_id: u64, repo_id: i64) -> Step {
    let unknown = Step::Done(Verdict::Unknown);
    // The login is looked up from the immutable id on every check.
    let path = format!("/user/{user_id}");
    let Ok(user) = call(state, reqwest::Method::GET, &path, token, None).await else { return unknown };
    let login = match user.status {
        200 => match user.body.get("login").and_then(Value::as_str).filter(|l| valid_login(l)) {
            Some(login) if user.body.get("id").and_then(Value::as_u64) == Some(user_id) => login.to_string(),
            _ => return unknown,
        },
        404 => return Step::Done(Verdict::Denied),
        401 => return Step::Unauthorized,
        _ => return unknown,
    };
    // By repository id: immune to renames, transfers and a freed name being taken by another repository.
    let path = format!("/repositories/{repo_id}/collaborators/{login}/permission");
    let Ok(reply) = call(state, reqwest::Method::GET, &path, token, None).await else { return unknown };
    match reply.status {
        200 => match parse_collaborator_permission(&reply.body, user_id) {
            Some(Some(permission)) => Step::Done(Verdict::Member(permission.to_string())),
            Some(None) => Step::Done(Verdict::Denied),
            None => unknown,
        },
        // The installation can no longer see the repository (removed from the installation, deleted).
        404 => Step::Done(Verdict::WorkspaceGone),
        401 => Step::Unauthorized,
        // 403 and everything else (allow lists, secondary rate limits without headers) prove nothing.
        _ => unknown,
    }
}

/// Asks GitHub, through the App, whether `user_id` (`github:<numeric id>`) may access the workspace.
pub async fn verify_member(state: &AppState, workspace: &WorkspaceRow, user_id: &str) -> Verdict {
    let Some(numeric) = user_id.strip_prefix("github:").and_then(|n| n.parse::<u64>().ok()).filter(|n| *n > 0) else {
        return Verdict::Denied;
    };
    let (Some(installation_id), Some(repo_id)) = (workspace.github_installation_id, workspace.github_repo_id) else {
        return Verdict::Denied;
    };
    // A rejected cached token gets exactly one retry with a fresh one.
    for attempt in 0..2 {
        let token = match installation_token(state, installation_id, Some(repo_id), attempt > 0).await {
            Ok(token) => token,
            Err(TokenError::Gone) => return Verdict::WorkspaceGone,
            Err(TokenError::Unavailable) => return Verdict::Unknown,
        };
        match verify_with_token(state, &token, numeric, repo_id).await {
            Step::Done(verdict) => return verdict,
            Step::Unauthorized => state.github.forget_token((installation_id, Some(repo_id))),
        }
    }
    Verdict::Unknown
}

// -------------------------------------------------------------- access

/// Result of an access check.
#[derive(Debug, PartialEq, Eq)]
pub enum Access {
    Allowed(String),
    Denied,
}

/// Revokes one user's peers in a workspace and closes their sockets.
fn revoke_member(state: &AppState, workspace_id: &str, user_id: &str) {
    match state.store.revoke_member(workspace_id, user_id) {
        Ok(ids) => {
            state.board.kick_peers(&ids, codes::ACCESS_REVOKED, "Repository access removed");
            state.store.audit(user_id, "github:access-revoked", Some(workspace_id));
        }
        Err(e) => tracing::error!("revoke_member: {e}"),
    }
}

/// Revokes every peer of a workspace whose repository or installation stayed gone.
fn revoke_workspace(state: &AppState, workspace_id: &str) {
    match state.store.revoke_workspace_access(workspace_id) {
        Ok(ids) => {
            state.board.kick_peers(&ids, codes::ACCESS_REVOKED, "Repository is no longer available");
            state.store.audit("relay", "github:workspace-revoked", Some(workspace_id));
        }
        Err(e) => tracing::error!("revoke_workspace_access: {e}"),
    }
}

/// Closes a user's live sockets in a workspace without touching their secrets or membership.
fn suspend_sockets(state: &AppState, workspace_id: &str, user_id: &str, why: &str) {
    if let Ok(ids) = state.store.live_peer_ids(workspace_id, user_id) {
        state.board.kick_peers(&ids, codes::ACCESS_REVOKED, why);
    }
}

/// Whether `user_id` still has access to a GitHub workspace.
///
/// A membership confirmed within `max_age_ms` is trusted. An older one is re-verified:
/// * the user is explicitly not a collaborator: peers revoked, membership removed;
/// * the installation or repository is gone: refused now and sockets closed, but nothing is revoked
///   until it is still gone [`GONE_CONFIRM_MS`] later (then every peer of the workspace is), so a
///   suspension or reinstall followed by a sync restores access;
/// * GitHub unreachable: the old answer stands for [`GRACE_MS`] past the last confirmation, then
///   access is refused (nothing deleted).
pub async fn recheck(state: &AppState, workspace: &WorkspaceRow, user_id: &str, max_age_ms: i64) -> Access {
    let current = |state: &AppState| state.store.get_member(&workspace.workspace_id, user_id).ok().flatten();
    // Without the App nothing can vouch for a repository: fail closed, whatever the stored state says.
    if !state.config.app_mode() {
        return Access::Denied;
    }
    let Some(member) = current(state) else { return Access::Denied };
    if now_ms() - member.checked_at < max_age_ms {
        return Access::Allowed(member.permission);
    }
    let verdict = match tokio::time::timeout(state.github.check_wait, state.github.checks.acquire()).await {
        Ok(Ok(_permit)) => {
            // Another task may have refreshed (or removed) the membership while this one waited.
            match current(state) {
                None => return Access::Denied,
                Some(m) if now_ms() - m.checked_at < max_age_ms => return Access::Allowed(m.permission),
                Some(_) => {}
            }
            verify_member(state, workspace, user_id).await
        }
        // No verification slot in time: GitHub is slow or we are saturated. Not a verdict on the user.
        _ => Verdict::Unknown,
    };
    if !matches!(verdict, Verdict::Member(_)) {
        let _ = state.store.record_attempt(&workspace.workspace_id, user_id, now_ms());
    }
    match verdict {
        Verdict::Member(permission) => {
            state.github.clear_gone(&workspace.workspace_id);
            if let Err(e) = state.store.touch_member(&workspace.workspace_id, user_id, &permission, now_ms()) {
                tracing::error!("touch_member: {e}");
            }
            Access::Allowed(permission)
        }
        Verdict::Denied => {
            revoke_member(state, &workspace.workspace_id, user_id);
            Access::Denied
        }
        Verdict::WorkspaceGone => {
            if state.github.confirm_gone(&workspace.workspace_id, now_ms()) {
                state.github.clear_gone(&workspace.workspace_id);
                revoke_workspace(state, &workspace.workspace_id);
            } else {
                suspend_sockets(state, &workspace.workspace_id, user_id, "Repository is not available right now");
            }
            Access::Denied
        }
        Verdict::Unknown => {
            if now_ms() - member.checked_at < GRACE_MS {
                Access::Allowed(member.permission)
            } else {
                suspend_sockets(state, &workspace.workspace_id, user_id, "Repository access could not be verified");
                Access::Denied
            }
        }
    }
}

/// Access check for minting: current membership, re-verified when stale.
pub async fn check_access(state: &AppState, workspace: &WorkspaceRow, user_id: &str) -> Access {
    recheck(state, workspace, user_id, FRESH_MS).await
}

/// The signed-in user's GitHub workspaces for `/auth/me`, in repository-name order. Fresh memberships
/// are shown as stored. Stale ones are re-checked oldest first (at most [`ME_RECHECK_LIMIT`] per call);
/// the rest stay visible while still inside the [`GRACE_MS`] window in which the relay itself still
/// honours them, and drop out only once that window has passed. A user who lost access therefore stops
/// seeing the repository after a bounded time, and nobody's repositories vanish just because there
/// are more than [`ME_RECHECK_LIMIT`] of them.
pub async fn visible_workspaces(state: &AppState, user_id: &str) -> Vec<(WorkspaceRow, String)> {
    // A collaborator on someone else's private repo never enters this user's
    // installation listing, so no membership row exists yet to list. Probe
    // known GitHub workspaces the user is not a member of once per call
    // (bounded by the verification semaphore); a Member verdict creates the
    // membership, so the repo appears without needing a fresh login sync.
    match state.store.list_known_github_workspaces() {
        Ok(known) => {
            for workspace in known {
                if state.store.get_member(&workspace.workspace_id, user_id).ok().flatten().is_some() {
                    continue;
                }
                if let Verdict::Member(permission) = verify_member(state, &workspace, user_id).await {
                    let _ = state.store.upsert_member(&workspace.workspace_id, user_id, &permission);
                }
            }
        }
        Err(e) => tracing::warn!("collaborator discovery list: {e}"),
    }
    let rows = state.store.list_github_workspaces_for_user(user_id).unwrap_or_default();
    let now = now_ms();
    let mut stale: Vec<usize> = (0..rows.len()).filter(|&i| now - rows[i].2 >= FRESH_MS).collect();
    stale.sort_by_key(|&i| rows[i].2);
    let recheck_ix: HashSet<usize> = stale.into_iter().take(ME_RECHECK_LIMIT).collect();

    let outcomes = futures_util::future::join_all(rows.into_iter().enumerate().map(|(i, (workspace, permission, checked_at))| {
        let recheck_this = recheck_ix.contains(&i);
        async move {
            if recheck_this {
                return match check_access(state, &workspace, user_id).await {
                    Access::Allowed(p) => Some((workspace, p)),
                    Access::Denied => None,
                };
            }
            // Fresh, or stale but still inside the grace window.
            (now - checked_at < GRACE_MS).then_some((workspace, permission))
        }
    }))
    .await;
    outcomes.into_iter().flatten().collect()
}

/// Whether a peer may connect. Peers of non-GitHub workspaces are not governed by GitHub.
pub async fn authorize_peer(state: &AppState, peer: &PeerRow) -> bool {
    let workspace = match state.store.get_workspace(&peer.workspace_id) {
        Ok(Some(w)) => w,
        // The implicit `default` workspace of legacy peers has no row.
        Ok(None) => return true,
        Err(_) => return false,
    };
    if workspace.github_repo_id.is_none() {
        return true;
    }
    matches!(check_access(state, &workspace, &peer.owner_id).await, Access::Allowed(_))
}

// ---------------------------------------------------------------- sweep

/// Orders stale members so those with a live socket come first (they are the ones whose access is
/// actually in use), keeping the oldest-first order within each group.
pub fn order_for_sweep(members: Vec<(String, String)>, connected: &HashSet<(String, String)>) -> Vec<(String, String)> {
    let (online, offline): (Vec<_>, Vec<_>) = members.into_iter().partition(|m| connected.contains(m));
    online.into_iter().chain(offline).collect()
}

/// `(workspace, user)` pairs that currently have a connected socket.
fn connected_members(state: &AppState) -> HashSet<(String, String)> {
    let ids: Vec<String> = state
        .board
        .active_connections
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .values()
        .map(|c| c.instance_id.clone())
        .collect();
    ids.iter()
        .filter_map(|id| state.store.get_peer(id).ok().flatten())
        .map(|p| (p.workspace_id, p.owner_id))
        .collect()
}

/// One sweep pass within `budget`: re-verifies stale members that hold live peers, connected ones
/// first, until the backlog is drained or the budget is spent (bounded concurrency throughout).
/// Members whose last check did not conclude are skipped for [`SWEEP_BACKOFF_MS`]. Returns how many
/// lost access.
pub async fn sweep_with_budget(state: &AppState, budget: Duration) -> usize {
    if !state.config.app_mode() {
        return 0;
    }
    let now = now_ms();
    let stale = match state.store.list_stale_members(now - SWEEP_STALE_MS, now - SWEEP_BACKOFF_MS, SWEEP_SNAPSHOT) {
        Ok(rows) => rows,
        Err(e) => {
            tracing::error!("list_stale_members: {e}");
            return 0;
        }
    };
    let ordered = order_for_sweep(stale, &connected_members(state));
    let deadline = tokio::time::Instant::now() + budget;
    stream::iter(ordered)
        .take_while(|_| std::future::ready(tokio::time::Instant::now() < deadline))
        .map(|(workspace_id, user_id)| async move {
            let Ok(Some(workspace)) = state.store.get_workspace(&workspace_id) else { return false };
            recheck(state, &workspace, &user_id, SWEEP_STALE_MS).await == Access::Denied
        })
        .buffer_unordered(SWEEP_CONCURRENCY)
        .filter(|denied| std::future::ready(*denied))
        .count()
        .await
}

/// [`sweep_with_budget`] with the standard [`SWEEP_BUDGET`].
pub async fn sweep_once(state: &AppState) -> usize {
    sweep_with_budget(state, SWEEP_BUDGET).await
}

/// Runs [`sweep_once`] every [`SWEEP_INTERVAL`] for as long as the process lives.
pub fn spawn_sweeper(state: Arc<AppState>) {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval_at(tokio::time::Instant::now() + SWEEP_INTERVAL, SWEEP_INTERVAL);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tick.tick().await;
            let revoked = sweep_once(&state).await;
            if revoked > 0 {
                tracing::info!("[coordinate] github sweep revoked {revoked} membership(s)");
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::signature::{UnparsedPublicKey, RSA_PKCS1_2048_8192_SHA256};

    const PKCS1: &str = include_str!("../tests/fixtures/throwaway-app-key.pem");
    const PKCS8: &str = include_str!("../tests/fixtures/throwaway-app-key-pkcs8.pem");
    const OTHER: &str = include_str!("../tests/fixtures/throwaway-other-key.pem");

    #[test]
    fn parses_pkcs1_and_pkcs8_to_the_same_key() {
        let a = parse_private_key(PKCS1).unwrap();
        let b = parse_private_key(PKCS8).unwrap();
        assert_eq!(a, b);
        assert_ne!(a, parse_private_key(OTHER).unwrap());
        assert_eq!(format!("{a:?}"), "AppKey(<redacted>)");
    }

    #[test]
    fn accepts_escaped_newlines_quotes_and_crlf() {
        let reference = parse_private_key(PKCS1).unwrap();
        let escaped = PKCS1.trim().replace('\n', "\\n");
        assert_eq!(parse_private_key(&escaped).unwrap(), reference);
        assert_eq!(parse_private_key(&format!("\"{escaped}\"")).unwrap(), reference);
        assert_eq!(parse_private_key(&PKCS1.replace('\n', "\r\n")).unwrap(), reference);
    }

    #[test]
    fn rejects_malformed_keys_without_echoing_them() {
        let body = PKCS1.lines().nth(1).unwrap();
        let truncated = PKCS1.lines().take(5).collect::<Vec<_>>().join("\n");
        let cases = [
            "".to_string(),
            "not a key".to_string(),
            truncated,
            PKCS1.replace("BEGIN RSA PRIVATE KEY", "BEGIN PUBLIC KEY").replace("END RSA PRIVATE KEY", "END PUBLIC KEY"),
            PKCS1.replace("BEGIN RSA", "BEGIN").replace("END RSA", "END"),
            PKCS1.replace(body, "!!!!"),
            "-----BEGIN ENCRYPTED PRIVATE KEY-----\nAAAA\n-----END ENCRYPTED PRIVATE KEY-----".to_string(),
        ];
        for case in cases {
            let err = parse_private_key(&case).err().unwrap_or_else(|| panic!("accepted {case:?}"));
            assert!(!err.contains(body), "{err}");
        }
    }

    #[test]
    fn jwt_is_rs256_with_the_documented_claims() {
        let cfg = GithubAppConfig::new("424242", "my-app", PKCS1).unwrap();
        let now = 1_800_000_000;
        let jwt = app_jwt(&cfg, now).unwrap();
        let parts: Vec<&str> = jwt.split('.').collect();
        assert_eq!(parts.len(), 3);
        let decode = |s: &str| serde_json::from_slice::<Value>(&URL_SAFE_NO_PAD.decode(s).unwrap()).unwrap();
        assert_eq!(decode(parts[0]), json!({"alg": "RS256", "typ": "JWT"}));
        assert_eq!(decode(parts[1]), json!({"iat": now - 60, "exp": now + 540, "iss": "424242"}));
        let signature = URL_SAFE_NO_PAD.decode(parts[2]).unwrap();
        let message = format!("{}.{}", parts[0], parts[1]);
        let public = UnparsedPublicKey::new(&RSA_PKCS1_2048_8192_SHA256, cfg.key.public_key_der());
        public.verify(message.as_bytes(), &signature).expect("signature verifies with the matching public key");
        let other = parse_private_key(OTHER).unwrap();
        let wrong = UnparsedPublicKey::new(&RSA_PKCS1_2048_8192_SHA256, other.public_key_der());
        assert!(wrong.verify(message.as_bytes(), &signature).is_err());
    }

    #[test]
    fn app_config_validates_every_field() {
        assert!(GithubAppConfig::new("1", "app-1", PKCS1).is_ok());
        for bad_id in ["", "abc", "12 3", "123456789012345678901"] {
            assert!(GithubAppConfig::new(bad_id, "app", PKCS1).is_err(), "{bad_id:?}");
        }
        for bad_slug in ["", "-app", "my app", "a/b", "a?b"] {
            assert!(GithubAppConfig::new("1", bad_slug, PKCS1).is_err(), "{bad_slug:?}");
        }
        assert!(GithubAppConfig::new("1", "app", "garbage").unwrap_err().starts_with("Invalid GITHUB_APP_PRIVATE_KEY"));
        assert_eq!(
            GithubAppConfig::new("1", "my-app", PKCS1).unwrap().install_url(),
            "https://github.com/apps/my-app/installations/new"
        );
    }

    #[test]
    fn github_timestamps_parse() {
        assert_eq!(parse_github_time("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_github_time("2000-03-01T00:00:00Z"), Some(951_868_800_000));
        assert_eq!(parse_github_time("2024-02-29T12:30:45Z"), Some(1_709_209_845_000));
        for bad in ["", "2024-02-29", "2024-13-01T00:00:00Z", "2024-02-29T25:00:00Z", "2024-02-29T12:30:45+00:00"] {
            assert_eq!(parse_github_time(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn permission_is_the_highest_flag() {
        let p = |v: Value| highest_permission(Some(&v));
        assert_eq!(p(json!({"admin": true, "push": true, "pull": true})), "admin");
        assert_eq!(p(json!({"admin": false, "maintain": true, "push": true})), "maintain");
        assert_eq!(p(json!({"push": true, "pull": true})), "push");
        assert_eq!(p(json!({"triage": true, "pull": true})), "triage");
        assert_eq!(p(json!({"pull": true})), "pull");
        assert_eq!(highest_permission(None), "pull");
    }

    #[test]
    fn collaborator_permission_is_mapped_and_checked_against_the_id() {
        let parse = |v: Value| parse_collaborator_permission(&v, 7);
        assert_eq!(parse(json!({"permission": "admin", "role_name": "admin", "user": {"id": 7}})), Some(Some("admin")));
        assert_eq!(parse(json!({"permission": "write", "role_name": "maintain"})), Some(Some("maintain")));
        assert_eq!(parse(json!({"permission": "write", "role_name": "write"})), Some(Some("push")));
        assert_eq!(parse(json!({"permission": "read", "role_name": "triage"})), Some(Some("triage")));
        assert_eq!(parse(json!({"permission": "read"})), Some(Some("pull")));
        // A custom role falls back to its base permission.
        assert_eq!(parse(json!({"permission": "write", "role_name": "release-manager"})), Some(Some("push")));
        assert_eq!(parse(json!({"permission": "none", "role_name": "none"})), Some(None));
        assert_eq!(parse(json!({"permission": "admin", "user": {"id": 8}})), None, "other user behind the login");
        assert_eq!(parse(json!({"role_name": "admin"})), None);
        assert_eq!(parse(json!({"permission": "bogus"})), None);
    }

    #[test]
    fn repository_names_are_path_safe() {
        for ok in ["octo/repo", "a-b/c_d.e", "A1/b"] {
            assert!(valid_full_name(ok), "{ok}");
        }
        for bad in ["", "repo", "a/", "/b", "a/b/c", "../x", "a/..", "a/b c", "a/b?x=1", "a/b#", "a/%2e", "a/b\n"] {
            assert!(!valid_full_name(bad), "{bad:?}");
        }
        assert!(valid_login("octo-cat") && !valid_login("") && !valid_login("a/b") && !valid_login("a b"));
        // Enterprise Managed User logins carry an underscore.
        assert!(valid_login("octocat_acme") && !valid_login("a.b") && !valid_login("a%2f"));
    }

    #[test]
    fn sweep_serves_connected_members_first_and_keeps_age_order() {
        let m = |w: &str, u: &str| (w.to_string(), u.to_string());
        let connected: HashSet<_> = [m("w", "c"), m("w", "e")].into_iter().collect();
        let ordered = order_for_sweep(vec![m("w", "a"), m("w", "c"), m("w", "d"), m("w", "e")], &connected);
        assert_eq!(ordered, [m("w", "c"), m("w", "e"), m("w", "a"), m("w", "d")]);
    }

    #[test]
    fn gone_needs_a_second_sighting_five_minutes_later() {
        let rt = GithubRuntime::default();
        assert!(!rt.confirm_gone("gh_1", 1_000));
        assert!(!rt.confirm_gone("gh_1", 1_000 + GONE_CONFIRM_MS - 1));
        assert!(rt.confirm_gone("gh_1", 1_000 + GONE_CONFIRM_MS));
        rt.clear_gone("gh_1");
        assert!(!rt.confirm_gone("gh_1", 1_000 + GONE_CONFIRM_MS + 1), "recovery restarts the count");
    }
}
