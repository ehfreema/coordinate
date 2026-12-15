//! Server configuration, loaded from the environment (plus an optional `.env`).

use std::path::PathBuf;

pub const DEFAULT_IDLE_TIMEOUT_MS: u64 = 30 * 60 * 1000;
pub const DEFAULT_MAX_SESSION_MS: u64 = 4 * 60 * 60 * 1000;
pub const DEFAULT_LOOP_GUARD_LIMIT: usize = 6;
pub const DEFAULT_REDELIVERY_MS: u64 = 60 * 1000;
pub const DEFAULT_AUTH_RATE_LIMIT_MAX: usize = 10;
pub const DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS: u64 = 60 * 1000;
pub const DEFAULT_PORT: u16 = 4320;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerConfig {
    pub host: String,
    pub port: u16,
    pub db_path: String,
    /// Multi-tenant public relay mode (`PUBLIC_RELAY=1|true`).
    pub public_relay: bool,
    /// Optional canonical wss/https URL shown by the public relay.
    pub public_url: Option<String>,
    pub idle_timeout_ms: u64,
    pub max_session_ms: u64,
    pub loop_guard_limit: usize,
    pub redelivery_ms: u64,
    pub auth_rate_limit_max: usize,
    pub auth_rate_limit_window_ms: u64,
    pub discord_client_id: Option<String>,
    pub discord_client_secret: Option<String>,
    pub discord_oauth_redirect_uri: Option<String>,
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

        let public_relay = get("PUBLIC_RELAY")
            .map(|v| {
                let v = v.trim().to_ascii_lowercase();
                v == "1" || v == "true"
            })
            .unwrap_or(false);

        Ok(Self {
            host: non_empty("SERVER_HOST").unwrap_or_else(|| "127.0.0.1".to_string()),
            port,
            db_path: non_empty("DB_PATH").unwrap_or_else(default_db_path),
            public_relay,
            public_url: non_empty("PUBLIC_URL"),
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
            discord_client_id: non_empty("DISCORD_CLIENT_ID"),
            discord_client_secret: non_empty("DISCORD_CLIENT_SECRET"),
            discord_oauth_redirect_uri: non_empty("DISCORD_OAUTH_REDIRECT_URI"),
        })
    }

    /// Discord OAuth2 login is available only when both client id and secret are configured.
    pub fn oauth_enabled(&self) -> bool {
        self.discord_client_id.is_some() && self.discord_client_secret.is_some()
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
    fn oauth_needs_both() {
        assert!(!cfg(&[("DISCORD_CLIENT_ID", "id")]).unwrap().oauth_enabled());
        assert!(!cfg(&[("DISCORD_CLIENT_SECRET", "s")]).unwrap().oauth_enabled());
        assert!(!cfg(&[("DISCORD_CLIENT_ID", ""), ("DISCORD_CLIENT_SECRET", "s")])
            .unwrap()
            .oauth_enabled());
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

    #[test]
    fn test_config_is_in_memory() {
        assert_eq!(ServerConfig::for_tests().db_path, ":memory:");
    }
}
