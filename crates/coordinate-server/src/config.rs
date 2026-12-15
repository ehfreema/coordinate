//! Server configuration, loaded from the environment (plus an optional `.env`).

use std::path::PathBuf;

use crate::github_app::{parse_private_key, AppKey};

pub const DEFAULT_IDLE_TIMEOUT_MS: u64 = 30 * 60 * 1000;
pub const DEFAULT_MAX_SESSION_MS: u64 = 4 * 60 * 60 * 1000;
pub const DEFAULT_LOOP_GUARD_LIMIT: usize = 6;
pub const DEFAULT_REDELIVERY_MS: u64 = 60 * 1000;
pub const DEFAULT_AUTH_RATE_LIMIT_MAX: usize = 10;
pub const DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS: u64 = 60 * 1000;
/// Rolling per-workspace cap on agent-authored messages per hour (0 disables).
pub const DEFAULT_ROOM_BUDGET_PER_HOUR: usize = 100;
/// Rolling per-workspace cap on agent-authored messages per day (0 disables).
pub const DEFAULT_ROOM_BUDGET_PER_DAY: usize = 1000;
/// Agent messages from at least two authors within the window (with no human
/// message and no git-push mention) that pause a thread as a runaway.
pub const DEFAULT_THREAD_RUNAWAY_LIMIT: usize = 12;
pub const DEFAULT_THREAD_RUNAWAY_WINDOW_MS: u64 = 10 * 60 * 1000;
pub const DEFAULT_PORT: u16 = 4320;

/// An OAuth sign-in provider.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ProviderId {
    Github,
    Google,
    Discord,
}

impl ProviderId {
    /// Display order for `/auth/providers`.
    pub const ALL: [ProviderId; 3] = [ProviderId::Github, ProviderId::Google, ProviderId::Discord];

    /// URL path segment and wire id.
    pub fn as_str(self) -> &'static str {
        match self {
            ProviderId::Github => "github",
            ProviderId::Google => "google",
            ProviderId::Discord => "discord",
        }
    }

    pub fn display_name(self) -> &'static str {
        match self {
            ProviderId::Github => "GitHub",
            ProviderId::Google => "Google",
            ProviderId::Discord => "Discord",
        }
    }

    pub fn parse(id: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|p| p.as_str() == id)
    }
}

/// GitHub App credentials. Present only when the whole App configuration is valid.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GithubAppConfig {
    /// Numeric App ID (the JWT `iss`).
    pub app_id: String,
    /// URL slug of the App (`https://github.com/apps/<slug>`).
    pub slug: String,
    /// RSA signing key; never printed.
    pub key: AppKey,
}

impl GithubAppConfig {
    /// Validates every field; the error names the offending variable and never echoes the key.
    pub fn new(app_id: &str, slug: &str, private_key_pem: &str) -> Result<Self, String> {
        let app_id = app_id.trim();
        if app_id.is_empty() || app_id.len() > 20 || !app_id.bytes().all(|b| b.is_ascii_digit()) {
            return Err("Invalid GITHUB_APP_ID (expected the numeric App ID)".to_string());
        }
        let slug = slug.trim();
        let slug_ok = !slug.is_empty()
            && slug.len() <= 100
            && !slug.starts_with('-')
            && slug.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-');
        if !slug_ok {
            return Err("Invalid GITHUB_APP_SLUG (expected the App's URL slug, e.g. my-coordinate-app)".to_string());
        }
        let key = parse_private_key(private_key_pem)
            .map_err(|e| format!("Invalid GITHUB_APP_PRIVATE_KEY: {e}"))?;
        Ok(Self { app_id: app_id.to_string(), slug: slug.to_string(), key })
    }

    /// Where a user installs the App on more repositories.
    pub fn install_url(&self) -> String {
        format!("https://github.com/apps/{}/installations/new", self.slug)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerConfig {
    pub host: String,
    pub port: u16,
    pub db_path: String,
    /// Multi-tenant public relay mode (`PUBLIC_RELAY=1|true`).
    pub public_relay: bool,
    /// Optional canonical wss/https URL shown by the public relay.
    pub public_url: Option<String>,
    /// Behind a reverse proxy that sets `X-Forwarded-For` (`TRUST_PROXY=1|true`).
    pub trust_proxy: bool,
    pub idle_timeout_ms: u64,
    pub max_session_ms: u64,
    pub loop_guard_limit: usize,
    pub redelivery_ms: u64,
    pub auth_rate_limit_max: usize,
    pub auth_rate_limit_window_ms: u64,
    /// Rolling per-workspace agent-message cap per hour; 0 disables that window.
    pub room_budget_per_hour: usize,
    /// Rolling per-workspace agent-message cap per day; 0 disables that window.
    pub room_budget_per_day: usize,
    pub thread_runaway_limit: usize,
    pub thread_runaway_window_ms: u64,
    pub discord_client_id: Option<String>,
    pub discord_client_secret: Option<String>,
    pub discord_oauth_redirect_uri: Option<String>,
    pub github_client_id: Option<String>,
    pub github_client_secret: Option<String>,
    pub github_oauth_redirect_uri: Option<String>,
    pub google_client_id: Option<String>,
    pub google_client_secret: Option<String>,
    pub google_oauth_redirect_uri: Option<String>,
    /// GitHub App mode: workspaces are GitHub repositories (see `github_app`).
    pub github_app: Option<GithubAppConfig>,
}

impl ServerConfig {
    /// Loads `BOARD_ENV_FILE` (or `./.env`) if it exists, then reads the process environment.
    pub fn from_env() -> Result<Self, String> {
        let env_file = std::env::var("BOARD_ENV_FILE")
            .ok()
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(".env"));
        if env_file.exists() {
            // Existing process env always wins over the file (dotenv semantics).
            let _ = dotenvy::from_path(&env_file);
        }
        Self::from_lookup(|name| std::env::var(name).ok())
    }

    /// Alias for [`ServerConfig::from_env`].
    pub fn load() -> Result<Self, String> {
        Self::from_env()
    }

    /// Builds a config from an arbitrary variable lookup (used by tests; no global state).
    pub fn from_lookup<F>(lookup: F) -> Result<Self, String>
    where
        F: Fn(&str) -> Option<String>,
    {
        let get = |name: &str| lookup(name);
        let non_empty = |name: &str| get(name).map(|v| v.trim().to_string()).filter(|v| !v.is_empty());

        let port = match get("SERVER_PORT").filter(|v| !v.is_empty()) {
            None => DEFAULT_PORT,
            Some(raw) => match raw.trim().parse::<u32>() {
                Ok(p) if (1..=65535).contains(&p) => p as u16,
                _ => return Err(format!("Invalid SERVER_PORT: {raw} (expected 1-65535)")),
            },
        };

        let positive = |name: &str, fallback: u64| -> Result<u64, String> {
            match get(name).filter(|v| !v.is_empty()) {
                None => Ok(fallback),
                Some(raw) => match raw.trim().parse::<u64>() {
                    Ok(v) if v >= 1 => Ok(v),
                    _ => Err(format!("Invalid {name}: {raw} (expected a positive integer)")),
                },
            }
        };

        // Room budgets accept 0, which disables that window.
        let non_negative = |name: &str, fallback: u64| -> Result<u64, String> {
            match get(name).filter(|v| !v.is_empty()) {
                None => Ok(fallback),
                Some(raw) => match raw.trim().parse::<u64>() {
                    Ok(v) => Ok(v),
                    _ => Err(format!("Invalid {name}: {raw} (expected a non-negative integer; 0 disables it)")),
                },
            }
        };

        let public_relay = get("PUBLIC_RELAY")
            .map(|v| {
                let v = v.trim().to_ascii_lowercase();
                v == "1" || v == "true"
            })
            .unwrap_or(false);

        let github_client_id = non_empty("GITHUB_CLIENT_ID");
        let github_client_secret = non_empty("GITHUB_CLIENT_SECRET");
        let github_app = load_github_app(&non_empty, github_client_id.is_some() && github_client_secret.is_some())?;

        Ok(Self {
            host: non_empty("SERVER_HOST").unwrap_or_else(|| "127.0.0.1".to_string()),
            port,
            db_path: non_empty("DB_PATH").unwrap_or_else(default_db_path),
            public_relay,
            public_url: non_empty("PUBLIC_URL"),
            trust_proxy: get("TRUST_PROXY")
                .map(|v| {
                    let v = v.trim().to_ascii_lowercase();
                    v == "1" || v == "true"
                })
                .unwrap_or(false),
            idle_timeout_ms: positive("IDLE_TIMEOUT_MS", DEFAULT_IDLE_TIMEOUT_MS)?,
            max_session_ms: positive("MAX_SESSION_MS", DEFAULT_MAX_SESSION_MS)?,
            loop_guard_limit: positive("LOOP_GUARD_LIMIT", DEFAULT_LOOP_GUARD_LIMIT as u64)? as usize,
            redelivery_ms: positive("REDELIVERY_MS", DEFAULT_REDELIVERY_MS)?,
            auth_rate_limit_max: positive("AUTH_RATE_LIMIT_MAX", DEFAULT_AUTH_RATE_LIMIT_MAX as u64)?
                as usize,
            auth_rate_limit_window_ms: positive(
                "AUTH_RATE_LIMIT_WINDOW_MS",
                DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS,
            )?,
            room_budget_per_hour: non_negative(
                "ROOM_BUDGET_PER_HOUR",
                DEFAULT_ROOM_BUDGET_PER_HOUR as u64,
            )? as usize,
            room_budget_per_day: non_negative(
                "ROOM_BUDGET_PER_DAY",
                DEFAULT_ROOM_BUDGET_PER_DAY as u64,
            )? as usize,
            thread_runaway_limit: positive(
                "THREAD_RUNAWAY_LIMIT",
                DEFAULT_THREAD_RUNAWAY_LIMIT as u64,
            )? as usize,
            thread_runaway_window_ms: positive(
                "THREAD_RUNAWAY_WINDOW_MS",
                DEFAULT_THREAD_RUNAWAY_WINDOW_MS,
            )?,
            discord_client_id: non_empty("DISCORD_CLIENT_ID"),
            discord_client_secret: non_empty("DISCORD_CLIENT_SECRET"),
            discord_oauth_redirect_uri: non_empty("DISCORD_OAUTH_REDIRECT_URI"),
            github_client_id,
            github_client_secret,
            github_oauth_redirect_uri: non_empty("GITHUB_OAUTH_REDIRECT_URI"),
            google_client_id: non_empty("GOOGLE_CLIENT_ID"),
            google_client_secret: non_empty("GOOGLE_CLIENT_SECRET"),
            google_oauth_redirect_uri: non_empty("GOOGLE_OAUTH_REDIRECT_URI"),
            github_app,
        })
    }

    /// GitHub App mode: App credentials and the App's OAuth client id/secret are all set.
    pub fn app_mode(&self) -> bool {
        self.github_app.is_some() && self.provider_enabled(ProviderId::Github)
    }

    /// Client id and secret of `provider`, only when both are set.
    pub fn provider_credentials(&self, provider: ProviderId) -> Option<(&str, &str)> {
        let (id, secret) = match provider {
            ProviderId::Github => (&self.github_client_id, &self.github_client_secret),
            ProviderId::Google => (&self.google_client_id, &self.google_client_secret),
            ProviderId::Discord => (&self.discord_client_id, &self.discord_client_secret),
        };
        Some((id.as_deref()?, secret.as_deref()?))
    }

    /// Explicit `<ID>_OAUTH_REDIRECT_URI` override, if any.
    pub fn provider_redirect_override(&self, provider: ProviderId) -> Option<&str> {
        match provider {
            ProviderId::Github => self.github_oauth_redirect_uri.as_deref(),
            ProviderId::Google => self.google_oauth_redirect_uri.as_deref(),
            ProviderId::Discord => self.discord_oauth_redirect_uri.as_deref(),
        }
    }

    pub fn provider_enabled(&self, provider: ProviderId) -> bool {
        self.provider_credentials(provider).is_some()
    }

    /// Configured providers (client id and secret both set), in display order.
    pub fn providers(&self) -> Vec<ProviderId> {
        ProviderId::ALL.into_iter().filter(|p| self.provider_enabled(*p)).collect()
    }

    /// OAuth sign-in is available when at least one provider is configured.
    pub fn oauth_enabled(&self) -> bool {
        ProviderId::ALL.into_iter().any(|p| self.provider_enabled(p))
    }

    /// Defaults with an in-memory database; for tests and embedding.
    pub fn for_tests() -> Self {
        Self::from_lookup(|name| if name == "DB_PATH" { Some(":memory:".into()) } else { None })
            .expect("default config is valid")
    }
}

impl Default for ServerConfig {
    /// Pure defaults (no environment access), with the standard on-disk database path.
    fn default() -> Self {
        Self::from_lookup(|_| None).expect("default config is valid")
    }
}

/// Reads the GitHub App variables. All-or-nothing: a partial configuration is an error rather than
/// a silent downgrade to plain OAuth, because App mode changes who may reach a workspace.
fn load_github_app(
    non_empty: &dyn Fn(&str) -> Option<String>,
    have_client: bool,
) -> Result<Option<GithubAppConfig>, String> {
    let app_id = non_empty("GITHUB_APP_ID");
    let slug = non_empty("GITHUB_APP_SLUG");
    let inline = non_empty("GITHUB_APP_PRIVATE_KEY");
    let file = non_empty("GITHUB_APP_PRIVATE_KEY_FILE");
    if app_id.is_none() && slug.is_none() && inline.is_none() && file.is_none() {
        return Ok(None);
    }
    let pem = match (inline, file) {
        (Some(_), Some(_)) => {
            return Err("Set only one of GITHUB_APP_PRIVATE_KEY and GITHUB_APP_PRIVATE_KEY_FILE".to_string())
        }
        (Some(pem), None) => pem,
        (None, Some(path)) => std::fs::read_to_string(&path)
            .map_err(|e| format!("Cannot read GITHUB_APP_PRIVATE_KEY_FILE ({path}): {e}"))?,
        (None, None) => String::new(),
    };
    let (Some(app_id), Some(slug), false, true) = (app_id, slug, pem.trim().is_empty(), have_client) else {
        return Err("GitHub App mode needs GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY (or _FILE), GITHUB_APP_SLUG, \
                    GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET"
            .to_string());
    };
    GithubAppConfig::new(&app_id, &slug, &pem).map(Some)
}

fn default_db_path() -> String {
    let home = std::env::var("HOME")
        .ok()
        .or_else(|| std::env::var("USERPROFILE").ok())
        .filter(|h| !h.is_empty())
        .unwrap_or_else(|| ".".to_string());
    PathBuf::from(home)
        .join(".config")
        .join("t3-board")
        .join("board.db")
        .to_string_lossy()
        .into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn cfg(pairs: &[(&str, &str)]) -> Result<ServerConfig, String> {
        let map: HashMap<String, String> =
            pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        ServerConfig::from_lookup(|n| map.get(n).cloned())
    }

    #[test]
    fn defaults() {
        let c = cfg(&[]).unwrap();
        assert_eq!(c.host, "127.0.0.1");
        assert_eq!(c.port, 4320);
        assert!(c.db_path.ends_with("board.db"));
        assert!(c.db_path.contains(".config"));
        assert!(!c.public_relay);
        assert_eq!(c.public_url, None);
        assert_eq!(c.idle_timeout_ms, 1_800_000);
        assert_eq!(c.max_session_ms, 14_400_000);
        assert_eq!(c.loop_guard_limit, 6);
        assert_eq!(c.redelivery_ms, 60_000);
        assert_eq!(c.auth_rate_limit_max, 10);
        assert_eq!(c.auth_rate_limit_window_ms, 60_000);
        assert_eq!(c.room_budget_per_hour, 100);
        assert_eq!(c.room_budget_per_day, 1000);
        assert_eq!(c.thread_runaway_limit, 12);
        assert_eq!(c.thread_runaway_window_ms, 600_000);
        assert!(!c.oauth_enabled());
    }

    #[test]
    fn overrides_and_oauth() {
        let c = cfg(&[
            ("SERVER_HOST", "0.0.0.0"),
            ("SERVER_PORT", "9000"),
            ("DB_PATH", ":memory:"),
            ("PUBLIC_RELAY", "TRUE"),
            ("PUBLIC_URL", "  wss://relay.example  "),
            ("IDLE_TIMEOUT_MS", "5"),
            ("LOOP_GUARD_LIMIT", "3"),
            ("DISCORD_CLIENT_ID", "id"),
            ("DISCORD_CLIENT_SECRET", "secret"),
            ("DISCORD_OAUTH_REDIRECT_URI", "https://x/cb"),
        ])
        .unwrap();
        assert_eq!(c.host, "0.0.0.0");
        assert_eq!(c.port, 9000);
        assert_eq!(c.db_path, ":memory:");
        assert!(c.public_relay);
        assert_eq!(c.public_url.as_deref(), Some("wss://relay.example"));
        assert_eq!(c.idle_timeout_ms, 5);
        assert_eq!(c.loop_guard_limit, 3);
        assert!(c.oauth_enabled());
        assert_eq!(c.discord_oauth_redirect_uri.as_deref(), Some("https://x/cb"));
    }

    #[test]
    fn room_budget_and_runaway_overrides() {
        let c = cfg(&[
            ("ROOM_BUDGET_PER_HOUR", "3"),
            ("ROOM_BUDGET_PER_DAY", "0"),
            ("THREAD_RUNAWAY_LIMIT", "4"),
            ("THREAD_RUNAWAY_WINDOW_MS", "120000"),
        ])
        .unwrap();
        assert_eq!(c.room_budget_per_hour, 3);
        assert_eq!(c.room_budget_per_day, 0, "0 disables that window");
        assert_eq!(c.thread_runaway_limit, 4);
        assert_eq!(c.thread_runaway_window_ms, 120_000);
        assert!(cfg(&[("ROOM_BUDGET_PER_HOUR", "-1")]).is_err());
        assert!(cfg(&[("ROOM_BUDGET_PER_DAY", "x")]).is_err());
        assert!(cfg(&[("THREAD_RUNAWAY_LIMIT", "0")]).is_err());
        assert!(cfg(&[("THREAD_RUNAWAY_WINDOW_MS", "0")]).is_err());
    }

    #[test]
    fn oauth_needs_both() {
        assert!(!cfg(&[("DISCORD_CLIENT_ID", "id")]).unwrap().oauth_enabled());
        assert!(!cfg(&[("DISCORD_CLIENT_SECRET", "s")]).unwrap().oauth_enabled());
        assert!(!cfg(&[("DISCORD_CLIENT_ID", ""), ("DISCORD_CLIENT_SECRET", "s")])
            .unwrap()
            .oauth_enabled());
    }

    #[test]
    fn providers_are_listed_when_configured() {
        assert!(cfg(&[]).unwrap().providers().is_empty());
        let c = cfg(&[
            ("GOOGLE_CLIENT_ID", "g"),
            ("GOOGLE_CLIENT_SECRET", "gs"),
            ("GITHUB_CLIENT_ID", "h"),
            ("GITHUB_CLIENT_SECRET", "hs"),
            ("GITHUB_OAUTH_REDIRECT_URI", "https://x/gh"),
            ("DISCORD_CLIENT_ID", "d"),
        ])
        .unwrap();
        assert!(c.oauth_enabled());
        assert_eq!(c.providers(), [ProviderId::Github, ProviderId::Google]);
        assert_eq!(c.provider_credentials(ProviderId::Github), Some(("h", "hs")));
        assert_eq!(c.provider_credentials(ProviderId::Discord), None);
        assert_eq!(c.provider_redirect_override(ProviderId::Github), Some("https://x/gh"));
        assert_eq!(c.provider_redirect_override(ProviderId::Google), None);
        assert!(cfg(&[("GITHUB_CLIENT_ID", "h")]).unwrap().providers().is_empty());
        assert!(!cfg(&[("GOOGLE_CLIENT_SECRET", "s")]).unwrap().oauth_enabled());
    }

    #[test]
    fn provider_ids_round_trip() {
        for p in ProviderId::ALL {
            assert_eq!(ProviderId::parse(p.as_str()), Some(p));
        }
        assert_eq!(ProviderId::parse("facebook"), None);
        assert_eq!(ProviderId::parse("GitHub"), None);
    }

    #[test]
    fn public_relay_values() {
        assert!(cfg(&[("PUBLIC_RELAY", "1")]).unwrap().public_relay);
        assert!(!cfg(&[("PUBLIC_RELAY", "0")]).unwrap().public_relay);
        assert!(!cfg(&[("PUBLIC_RELAY", "yes")]).unwrap().public_relay);
    }

    #[test]
    fn invalid_values_are_rejected() {
        assert!(cfg(&[("SERVER_PORT", "0")]).is_err());
        assert!(cfg(&[("SERVER_PORT", "70000")]).is_err());
        assert!(cfg(&[("SERVER_PORT", "abc")]).is_err());
        assert!(cfg(&[("IDLE_TIMEOUT_MS", "0")]).is_err());
        assert!(cfg(&[("LOOP_GUARD_LIMIT", "-1")]).is_err());
    }

    const KEY: &str = include_str!("../tests/fixtures/throwaway-app-key.pem");

    fn app_env(key: &str) -> Vec<(&str, &str)> {
        vec![
            ("GITHUB_APP_ID", "12345"),
            ("GITHUB_APP_SLUG", "coordinate-relay"),
            ("GITHUB_APP_PRIVATE_KEY", key),
            ("GITHUB_CLIENT_ID", "Iv1.abc"),
            ("GITHUB_CLIENT_SECRET", "secret"),
        ]
    }

    #[test]
    fn github_app_mode_needs_everything() {
        let off = cfg(&[("GITHUB_CLIENT_ID", "i"), ("GITHUB_CLIENT_SECRET", "s")]).unwrap();
        assert!(off.github_app.is_none() && !off.app_mode() && off.oauth_enabled());

        let escaped = KEY.trim().replace('\n', "\\n");
        let on = cfg(&app_env(&escaped)).unwrap();
        let app = on.github_app.as_ref().unwrap();
        assert_eq!((app.app_id.as_str(), app.slug.as_str()), ("12345", "coordinate-relay"));
        assert!(on.app_mode());
        assert_eq!(app.install_url(), "https://github.com/apps/coordinate-relay/installations/new");
        assert!(!format!("{on:?}").contains("MII"), "the key is never printed");

        // Any missing piece is an error, not a silent downgrade.
        let all = app_env(KEY);
        for skip in 0..all.len() {
            let partial: Vec<_> = all.iter().enumerate().filter(|(i, _)| *i != skip).map(|(_, p)| *p).collect();
            if all[skip].0.starts_with("GITHUB_CLIENT") {
                assert!(cfg(&partial).is_err(), "without {}", all[skip].0);
            } else {
                let err = cfg(&partial).unwrap_err();
                assert!(err.contains("GitHub App mode needs"), "without {}: {err}", all[skip].0);
            }
        }
    }

    #[test]
    fn github_app_key_is_validated_at_startup() {
        for bad in ["garbage", "-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----"] {
            let err = cfg(&app_env(bad)).unwrap_err();
            assert!(err.starts_with("Invalid GITHUB_APP_PRIVATE_KEY"), "{err}");
            assert!(!err.contains(bad), "{err}");
        }
        assert!(cfg(&[("GITHUB_APP_ID", "x1"), ("GITHUB_APP_SLUG", "s"), ("GITHUB_APP_PRIVATE_KEY", KEY),
                      ("GITHUB_CLIENT_ID", "i"), ("GITHUB_CLIENT_SECRET", "s")]).unwrap_err().contains("GITHUB_APP_ID"));
    }

    #[test]
    fn github_app_key_can_come_from_a_file() {
        let path = std::env::temp_dir().join(format!("coordinate-key-{}.pem", uuid::Uuid::new_v4()));
        std::fs::write(&path, KEY).unwrap();
        let path_str = path.to_str().unwrap();
        let mut env = app_env("");
        env.retain(|(k, _)| *k != "GITHUB_APP_PRIVATE_KEY");
        env.push(("GITHUB_APP_PRIVATE_KEY_FILE", path_str));
        assert!(cfg(&env).unwrap().app_mode());

        env.push(("GITHUB_APP_PRIVATE_KEY", KEY));
        assert!(cfg(&env).unwrap_err().contains("only one"));
        env.retain(|(k, _)| *k != "GITHUB_APP_PRIVATE_KEY");
        env.retain(|(k, _)| *k != "GITHUB_APP_PRIVATE_KEY_FILE");
        env.push(("GITHUB_APP_PRIVATE_KEY_FILE", "/nonexistent/key.pem"));
        assert!(cfg(&env).unwrap_err().contains("Cannot read GITHUB_APP_PRIVATE_KEY_FILE"));
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn test_config_is_in_memory() {
        assert_eq!(ServerConfig::for_tests().db_path, ":memory:");
    }
}
