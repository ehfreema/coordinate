//! SQLite store. Schema is wire-compatible with `packages/server/src/db/store.ts`
//! (an existing `board.db` upgrades in place) plus the OAuth tables.
//! Legacy DBs still carry the old `owner_discord_id`, `discord_user_id` and
//! `discord_message_id` columns; they stay in place unused and their values
//! are copied into the renamed `owner_id` / `user_id` / `message_id`
//! columns by the migration in [`Store::open`] (see `backfill_renamed_columns`).

use std::collections::HashSet;
use std::path::Path;
use std::sync::{Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::Serialize;

const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS peers (
  instance_id       TEXT PRIMARY KEY,
  owner_id          TEXT NOT NULL,
  display_name      TEXT NOT NULL,
  secret_hash       TEXT NOT NULL,
  created_at        INTEGER NOT NULL,
  revoked_at        INTEGER,
  workspace_id      TEXT NOT NULL DEFAULT 'default'
);
CREATE INDEX IF NOT EXISTS idx_peers_secret ON peers(secret_hash);

CREATE TABLE IF NOT EXISTS workspaces (
  workspace_id      TEXT PRIMARY KEY,
  name              TEXT NOT NULL,
  invite_code_hash  TEXT NOT NULL UNIQUE,
  owner_id          TEXT,
  created_at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_workspaces_invite ON workspaces(invite_code_hash);

CREATE TABLE IF NOT EXISTS workspace_members (
  workspace_id  TEXT NOT NULL,
  user_id       TEXT NOT NULL,
  permission    TEXT NOT NULL,
  checked_at    INTEGER NOT NULL,
  last_attempt  INTEGER,
  PRIMARY KEY (workspace_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_workspace_members_user ON workspace_members(user_id);
CREATE INDEX IF NOT EXISTS idx_workspace_members_checked ON workspace_members(checked_at);

CREATE TABLE IF NOT EXISTS projects (
  project_id        TEXT PRIMARY KEY,
  forum_channel_id  TEXT NOT NULL,
  webhook_id        TEXT,
  webhook_token     TEXT,
  created_at        INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  session_id        TEXT PRIMARY KEY,
  instance_id       TEXT NOT NULL,
  project_id        TEXT NOT NULL,
  branch            TEXT,
  head_commit       TEXT,
  roles             TEXT NOT NULL DEFAULT '[]',
  state             TEXT NOT NULL DEFAULT 'active',
  stop_reason       TEXT,
  last_seen         INTEGER NOT NULL,
  last_activity_at  INTEGER NOT NULL DEFAULT 0,
  created_at        INTEGER NOT NULL,
  workspace_id      TEXT NOT NULL DEFAULT 'default'
);
CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_id);
CREATE INDEX IF NOT EXISTS idx_sessions_instance ON sessions(instance_id);

CREATE TABLE IF NOT EXISTS threads (
  thread_id      TEXT PRIMARY KEY,
  project_id     TEXT NOT NULL,
  title          TEXT NOT NULL,
  kind_tags      TEXT NOT NULL DEFAULT '[]',
  status         TEXT NOT NULL DEFAULT 'listening',
  created_by     TEXT,
  created_at     INTEGER NOT NULL,
  last_activity  INTEGER NOT NULL,
  workspace_id   TEXT NOT NULL DEFAULT 'default',
  paused_at      INTEGER,
  runaway_reset_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_threads_project ON threads(project_id);

CREATE TABLE IF NOT EXISTS thread_members (
  thread_id   TEXT NOT NULL,
  session_id  TEXT NOT NULL,
  joined_at   INTEGER NOT NULL,
  left_at     INTEGER,
  PRIMARY KEY (thread_id, session_id)
);

CREATE TABLE IF NOT EXISTS messages (
  message_id  TEXT PRIMARY KEY,
  thread_id           TEXT NOT NULL,
  author_kind         TEXT NOT NULL,
  author_id           TEXT NOT NULL,
  author_name         TEXT NOT NULL DEFAULT '',
  type                TEXT NOT NULL,
  "to"                TEXT NOT NULL DEFAULT 'all',
  body                TEXT NOT NULL DEFAULT '',
  refs                TEXT NOT NULL DEFAULT '[]',
  attachments         TEXT NOT NULL DEFAULT '[]',
  reply_needed        INTEGER NOT NULL DEFAULT 1,
  reply_to            TEXT,
  envelope_version    INTEGER NOT NULL DEFAULT 1,
  created_at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id);
CREATE INDEX IF NOT EXISTS idx_messages_created ON messages(created_at);

CREATE TABLE IF NOT EXISTS deliveries (
  message_id    TEXT NOT NULL,
  session_id    TEXT NOT NULL,
  delivered_at  INTEGER,
  acked_at      INTEGER,
  PRIMARY KEY (message_id, session_id)
);
CREATE INDEX IF NOT EXISTS idx_deliveries_session ON deliveries(session_id, acked_at);

CREATE TABLE IF NOT EXISTS invites (
  invite_id    TEXT PRIMARY KEY,
  from_session TEXT NOT NULL,
  to_session   TEXT NOT NULL,
  thread_id    TEXT NOT NULL,
  note         TEXT,
  status       TEXT NOT NULL DEFAULT 'pending',
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_invites_to ON invites(to_session, status);

CREATE TABLE IF NOT EXISTS claims (
  workspace_id TEXT NOT NULL DEFAULT 'default',
  resource    TEXT NOT NULL,
  project_id  TEXT NOT NULL,
  session_id  TEXT NOT NULL,
  expires_at  INTEGER NOT NULL,
  granted_at  INTEGER,
  thread_id   TEXT,
  PRIMARY KEY (workspace_id, resource, project_id)
);
CREATE INDEX IF NOT EXISTS idx_claims_expires ON claims(expires_at);

CREATE TABLE IF NOT EXISTS claim_queue (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id  TEXT NOT NULL DEFAULT 'default',
  resource      TEXT NOT NULL,
  project_id    TEXT NOT NULL,
  session_id    TEXT NOT NULL,
  instance_id   TEXT NOT NULL,
  ttl_minutes   INTEGER NOT NULL DEFAULT 30,
  thread_id     TEXT,
  priority      INTEGER NOT NULL DEFAULT 0,
  enqueued_at   INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL,
  UNIQUE (workspace_id, resource, project_id, session_id)
);
CREATE INDEX IF NOT EXISTS idx_claim_queue_key
  ON claim_queue(workspace_id, resource, project_id, priority DESC, id ASC);
CREATE INDEX IF NOT EXISTS idx_claim_queue_expires ON claim_queue(expires_at);
CREATE INDEX IF NOT EXISTS idx_claim_queue_session ON claim_queue(session_id, expires_at);

CREATE TABLE IF NOT EXISTS audit (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  ts      INTEGER NOT NULL,
  actor   TEXT NOT NULL,
  action  TEXT NOT NULL,
  detail  TEXT
);

CREATE TABLE IF NOT EXISTS oauth_states (
  state         TEXT PRIMARY KEY,
  kind          TEXT NOT NULL,
  workspace_id  TEXT,
  expires_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_oauth_states_expires ON oauth_states(expires_at);

-- Device-code sign-in: the app shows a short code, the human approves it in
-- the browser, and the app collects its own peer secret once. `peer_secret`
-- is cleared the moment it has been handed over.
CREATE TABLE IF NOT EXISTS device_codes (
  device_id     TEXT PRIMARY KEY,
  code          TEXT NOT NULL UNIQUE,
  status        TEXT NOT NULL,
  user_id       TEXT,
  workspace_id  TEXT,
  instance_id   TEXT,
  peer_secret   TEXT,
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL,
  claimed_at    INTEGER
);
CREATE INDEX IF NOT EXISTS idx_device_codes_expires ON device_codes(expires_at);

CREATE TABLE IF NOT EXISTS oauth_sessions (
  session_token_hash  TEXT PRIMARY KEY,
  user_id             TEXT NOT NULL,
  username            TEXT NOT NULL,
  display_name        TEXT NOT NULL,
  avatar              TEXT,
  created_at          INTEGER NOT NULL,
  expires_at          INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS thread_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id   TEXT NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT 'default',
  kind        TEXT NOT NULL,
  actor_kind  TEXT NOT NULL DEFAULT '',
  actor_id    TEXT NOT NULL DEFAULT '',
  actor_name  TEXT NOT NULL DEFAULT '',
  session_id  TEXT,
  resource    TEXT,
  message_id  TEXT,
  detail      TEXT NOT NULL DEFAULT '{}',
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_thread_events_thread ON thread_events(thread_id, created_at, id);
CREATE INDEX IF NOT EXISTS idx_thread_events_message ON thread_events(message_id);
"#;

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PeerRow {
    pub instance_id: String,
    pub owner_id: String,
    pub display_name: String,
    pub secret_hash: String,
    pub created_at: i64,
    pub revoked_at: Option<i64>,
    pub workspace_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct WorkspaceRow {
    pub workspace_id: String,
    pub name: String,
    pub invite_code_hash: String,
    pub owner_id: Option<String>,
    pub created_at: i64,
    /// GitHub repository id; set only for workspaces that mirror a repository (`gh_<id>`).
    pub github_repo_id: Option<i64>,
    pub github_installation_id: Option<i64>,
    /// `owner/repo` as last seen; display only, the repository id is the key.
    pub github_full_name: Option<String>,
}

/// One repository a user can reach through the GitHub App.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RepoGrant {
    pub repo_id: i64,
    pub installation_id: i64,
    pub full_name: String,
    /// `admin`, `maintain`, `push`, `triage` or `pull`.
    pub permission: String,
}

/// A user's membership of a GitHub workspace.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemberRow {
    pub permission: String,
    /// When GitHub last confirmed this membership (ms).
    pub checked_at: i64,
}

/// What a membership sync removed.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct SyncOutcome {
    /// Workspaces the user is no longer a member of.
    pub removed_workspaces: Vec<String>,
    /// Peers revoked because of that; their live sockets must be closed.
    pub revoked_instances: Vec<String>,
}

/// Workspace id of a GitHub repository.
pub fn github_workspace_id(repo_id: i64) -> String {
    format!("gh_{repo_id}")
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ProjectRow {
    pub project_id: String,
    pub forum_channel_id: String,
    pub webhook_id: Option<String>,
    pub webhook_token: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct OAuthStateRow {
    /// SHA-256 of the `state` parameter handed to the provider.
    pub state: String,
    pub kind: String,
    pub workspace_id: Option<String>,
    /// Provider id the state was issued for. Legacy rows with a NULL or
    /// unsupported provider are treated as invalid on read (see
    /// [`Store::consume_oauth_state`]) and never reach callers.
    pub provider: String,
    /// SHA-256 of the browser-bound nonce cookie (login-CSRF defence).
    pub nonce_hash: Option<String>,
    /// PKCE verifier for the token exchange; never leaves the server.
    pub code_verifier: Option<String>,
    pub expires_at: i64,
}

/// A device sign-in waiting for (or holding) human approval.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct DeviceCodeRow {
    pub device_id: String,
    pub code: String,
    /// `pending`, `approved`, or `claimed`.
    pub status: String,
    pub user_id: Option<String>,
    pub workspace_id: Option<String>,
    pub instance_id: Option<String>,
    /// Only present between approval and the single claim.
    pub peer_secret: Option<String>,
    pub created_at: i64,
    pub expires_at: i64,
    pub claimed_at: Option<i64>,
}

/// Input for [`Store::create_device_code`].
#[derive(Debug, Clone, Copy)]
pub struct NewDeviceCode<'a> {
    pub device_id: &'a str,
    pub code: &'a str,
    pub created_at: i64,
    pub expires_at: i64,
}

/// Input for [`Store::approve_device_code`].
#[derive(Debug, Clone, Copy)]
pub struct ApproveDeviceCode<'a> {
    pub code: &'a str,
    pub user_id: &'a str,
    pub workspace_id: &'a str,
    pub instance_id: &'a str,
    pub peer_secret: &'a str,
    pub now: i64,
}

fn read_device_code(db: &Connection, column: &str, value: &str) -> rusqlite::Result<Option<DeviceCodeRow>> {
    db.query_row(
        &format!(
            "SELECT device_id, code, status, user_id, workspace_id, instance_id, peer_secret,
                    created_at, expires_at, claimed_at
               FROM device_codes WHERE {column} = ?1"
        ),
        [value],
        |r| {
            Ok(DeviceCodeRow {
                device_id: r.get(0)?,
                code: r.get(1)?,
                status: r.get(2)?,
                user_id: r.get(3)?,
                workspace_id: r.get(4)?,
                instance_id: r.get(5)?,
                peer_secret: r.get(6)?,
                created_at: r.get(7)?,
                expires_at: r.get(8)?,
                claimed_at: r.get(9)?,
            })
        },
    )
    .optional()
}

/// Input for [`Store::create_oauth_state`].
#[derive(Debug, Clone, Copy)]
pub struct NewOAuthState<'a> {
    pub state: &'a str,
    pub kind: &'a str,
    pub workspace_id: Option<&'a str>,
    pub provider: &'a str,
    pub nonce_hash: &'a str,
    pub code_verifier: Option<&'a str>,
    pub expires_at: i64,
}

/// Input for [`Store::create_oauth_session`].
#[derive(Debug, Clone, Copy)]
pub struct NewOAuthSession<'a> {
    pub session_token_hash: &'a str,
    /// Identity key; see `oauth::identity_key`.
    pub identity: &'a str,
    pub provider: &'a str,
    pub username: &'a str,
    pub display_name: &'a str,
    /// Legacy avatar column (unused by current providers, which supply `avatar_url`).
    pub avatar: Option<&'a str>,
    pub avatar_url: Option<&'a str>,
    pub expires_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct OAuthSessionRow {
    pub session_token_hash: String,
    pub user_id: String,
    pub username: String,
    pub display_name: String,
    pub avatar: Option<String>,
    /// Provider id. Legacy rows with a NULL or unsupported provider are
    /// treated as expired on read (see [`Store::get_oauth_session`]).
    pub provider: String,
    pub avatar_url: Option<String>,
    pub created_at: i64,
    pub expires_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct AuditRow {
    pub id: i64,
    pub ts: i64,
    pub actor: String,
    pub action: String,
    pub detail: Option<String>,
}

fn peer_from_row(r: &Row<'_>) -> rusqlite::Result<PeerRow> {
    Ok(PeerRow {
        instance_id: r.get("instance_id")?,
        owner_id: r.get("owner_id")?,
        display_name: r.get("display_name")?,
        secret_hash: r.get("secret_hash")?,
        created_at: r.get("created_at")?,
        revoked_at: r.get("revoked_at")?,
        workspace_id: r.get("workspace_id")?,
    })
}

fn workspace_from_row(r: &Row<'_>) -> rusqlite::Result<WorkspaceRow> {
    Ok(WorkspaceRow {
        workspace_id: r.get("workspace_id")?,
        name: r.get("name")?,
        invite_code_hash: r.get("invite_code_hash")?,
        owner_id: r.get("owner_id")?,
        created_at: r.get("created_at")?,
        github_repo_id: r.get("github_repo_id")?,
        github_installation_id: r.get("github_installation_id")?,
        github_full_name: r.get("github_full_name")?,
    })
}

/// Adds `column` to `table` when missing (`ddl` is the full column definition).
pub fn ensure_column(db: &Connection, table: &str, column: &str, ddl: &str) -> rusqlite::Result<()> {
    let mut stmt = db.prepare(&format!("PRAGMA table_info({table})"))?;
    let exists = stmt
        .query_map([], |r| r.get::<_, String>("name"))?
        .collect::<rusqlite::Result<Vec<_>>>()?
        .iter()
        .any(|name| name == column);
    drop(stmt);
    if !exists {
        db.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {ddl}"))?;
    }
    Ok(())
}

fn has_column(db: &Connection, table: &str, column: &str) -> rusqlite::Result<bool> {
    let mut stmt = db.prepare(&format!("PRAGMA table_info({table})"))?;
    let exists = stmt
        .query_map([], |r| r.get::<_, String>("name"))?
        .collect::<rusqlite::Result<Vec<_>>>()?
        .iter()
        .any(|name| name == column);
    Ok(exists)
}

/// Copies renamed identity/message columns from their legacy predecessors
/// when those old columns exist (existing DBs). The old columns are left in
/// place unused — SQLite columns are never dropped here. Idempotent: only
/// rows whose new column is still NULL are copied.
///
/// On legacy `messages` tables the old column remains the PRIMARY KEY, but
/// SQLite permits NULLs there, so new inserts write `message_id` only; the
/// unique index created below enforces `message_id` integrity on those DBs
/// (on fresh DBs `message_id` is itself the PRIMARY KEY).
/// Rebuilds tables whose legacy identity column is `NOT NULL` (peers and
/// oauth_sessions) so new inserts can write only the renamed column.
/// SQLite cannot drop a NOT NULL constraint in place, so the table is
/// recreated with the new schema and copied column-by-column; the legacy
/// column is dropped in the rebuild. `oauth_sessions` has schema v2 columns
/// (provider/avatar_url/user_id) added by [`ensure_column`] before this runs,
/// and is rebuilt here with the full current shape. No foreign keys reference
/// either table (verified on live DBs), so the rename dance is safe.
fn rebuild_legacy_identity_tables(db: &Connection) -> rusqlite::Result<()> {
    if has_column(db, "peers", "owner_discord_id")? {
        // Only rebuild when the legacy column still blocks inserts: after a
        // rebuild it is gone, so this is a one-time migration.
        db.execute_batch(
            r#"
            ALTER TABLE peers RENAME TO peers_legacy;
            CREATE TABLE peers (
              instance_id       TEXT PRIMARY KEY,
              owner_id          TEXT NOT NULL,
              display_name      TEXT NOT NULL,
              secret_hash       TEXT NOT NULL,
              created_at        INTEGER NOT NULL,
              revoked_at        INTEGER,
              workspace_id      TEXT NOT NULL DEFAULT 'default'
            );
            INSERT INTO peers (instance_id, owner_id, display_name, secret_hash, created_at, revoked_at, workspace_id)
              SELECT instance_id, COALESCE(owner_id, owner_discord_id), display_name, secret_hash, created_at, revoked_at, workspace_id FROM peers_legacy;
            DROP TABLE peers_legacy;
            CREATE INDEX IF NOT EXISTS idx_peers_secret ON peers(secret_hash);
            "#,
        )?;
    }
    if has_column(db, "oauth_sessions", "discord_user_id")? {
        db.execute_batch(
            r#"
            ALTER TABLE oauth_sessions RENAME TO oauth_sessions_legacy;
            CREATE TABLE oauth_sessions (
              session_token_hash  TEXT PRIMARY KEY,
              user_id             TEXT NOT NULL,
              username            TEXT NOT NULL,
              display_name        TEXT NOT NULL,
              provider            TEXT,
              avatar_url          TEXT,
              avatar              TEXT,
              created_at          INTEGER NOT NULL,
              expires_at          INTEGER NOT NULL
            );
            INSERT INTO oauth_sessions (session_token_hash, user_id, username, display_name, provider, avatar_url, avatar, created_at, expires_at)
              SELECT session_token_hash, COALESCE(user_id, discord_user_id), username, display_name, provider, avatar_url, avatar, created_at, expires_at FROM oauth_sessions_legacy;
            DROP TABLE oauth_sessions_legacy;
            "#,
        )?;
    }
    Ok(())
}

fn backfill_renamed_columns(db: &Connection) -> rusqlite::Result<()> {
    if has_column(db, "peers", "owner_discord_id")? {
        db.execute(
            "UPDATE peers SET owner_id = owner_discord_id WHERE owner_id IS NULL AND owner_discord_id IS NOT NULL",
            [],
        )?;
    }
    if has_column(db, "workspaces", "owner_discord_id")? {
        db.execute(
            "UPDATE workspaces SET owner_id = owner_discord_id WHERE owner_id IS NULL AND owner_discord_id IS NOT NULL",
            [],
        )?;
    }
    if has_column(db, "oauth_sessions", "discord_user_id")? {
        db.execute(
            "UPDATE oauth_sessions SET user_id = discord_user_id WHERE user_id IS NULL AND discord_user_id IS NOT NULL",
            [],
        )?;
    }
    if has_column(db, "messages", "discord_message_id")? {
        db.execute(
            "UPDATE messages SET message_id = discord_message_id WHERE message_id IS NULL AND discord_message_id IS NOT NULL",
            [],
        )?;
        db.execute("CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_message_id ON messages(message_id)", [])?;
    }
    Ok(())
}

/// Legacy DBs have `PRIMARY KEY (resource, project_id)` on claims, which would collide
/// across workspaces. Rebuild the table with the workspace-scoped key.
fn migrate_claims_primary_key(db: &Connection) -> rusqlite::Result<()> {
    let mut stmt = db.prepare("PRAGMA table_info(claims)")?;
    let pk_cols: Vec<String> = stmt
        .query_map([], |r| Ok((r.get::<_, String>("name")?, r.get::<_, i64>("pk")?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?
        .into_iter()
        .filter(|(_, pk)| *pk > 0)
        .map(|(n, _)| n)
        .collect();
    drop(stmt);
    if pk_cols.iter().any(|c| c == "workspace_id") {
        return Ok(());
    }
    db.execute_batch(
        r#"
        BEGIN;
        CREATE TABLE claims_v2 (
          workspace_id TEXT NOT NULL DEFAULT 'default',
          resource    TEXT NOT NULL,
          project_id  TEXT NOT NULL,
          session_id  TEXT NOT NULL,
          expires_at  INTEGER NOT NULL,
          granted_at  INTEGER,
          thread_id   TEXT,
          PRIMARY KEY (workspace_id, resource, project_id)
        );
        INSERT INTO claims_v2 (workspace_id, resource, project_id, session_id, expires_at)
          SELECT workspace_id, resource, project_id, session_id, expires_at FROM claims;
        DROP TABLE claims;
        ALTER TABLE claims_v2 RENAME TO claims;
        CREATE INDEX IF NOT EXISTS idx_claims_expires ON claims(expires_at);
        COMMIT;
        "#,
    )
}

/// Revokes `user_id`'s live peers in `workspace_id`; returns their instance ids.
fn revoke_user_peers(db: &Connection, workspace_id: &str, user_id: &str, now: i64) -> rusqlite::Result<Vec<String>> {
    let mut stmt = db.prepare(
        "SELECT instance_id FROM peers WHERE workspace_id = ?1 AND owner_id = ?2 AND revoked_at IS NULL",
    )?;
    let ids = stmt.query_map(params![workspace_id, user_id], |r| r.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
    drop(stmt);
    db.execute(
        "UPDATE peers SET revoked_at = ?3 WHERE workspace_id = ?1 AND owner_id = ?2 AND revoked_at IS NULL",
        params![workspace_id, user_id, now],
    )?;
    Ok(ids)
}

/// Best-effort audit write on an open connection.
pub fn audit(db: &Connection, actor: &str, action: &str, detail: Option<&str>) {
    let _ = db.execute(
        "INSERT INTO audit (ts, actor, action, detail) VALUES (?1, ?2, ?3, ?4)",
        params![now_ms(), actor, action, detail],
    );
}

/// Seeds `thread_events` from pre-existing messages and memberships so a
/// timeline read on an upgraded database still tells the whole story.
/// Idempotent: existing message/join/leave events are never duplicated.
fn backfill_thread_events(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO thread_events (thread_id, workspace_id, kind, actor_kind, actor_id, actor_name, session_id, message_id, created_at)
         SELECT m.thread_id, t.workspace_id, 'message', m.author_kind, m.author_id, m.author_name,
                (SELECT s.session_id FROM sessions s WHERE s.instance_id = m.author_id ORDER BY s.created_at DESC LIMIT 1),
                m.message_id, m.created_at
           FROM messages m JOIN threads t ON t.thread_id = m.thread_id
          WHERE NOT EXISTS (SELECT 1 FROM thread_events e WHERE e.message_id = m.message_id)
          ORDER BY m.created_at ASC, m.rowid ASC",
        [],
    )?;
    conn.execute(
        "INSERT INTO thread_events (thread_id, workspace_id, kind, actor_kind, actor_id, actor_name, session_id, created_at)
         SELECT tm.thread_id, t.workspace_id, 'join', 'agent', s.instance_id,
                COALESCE(p.display_name, s.instance_id), tm.session_id, tm.joined_at
           FROM thread_members tm
           JOIN threads t ON t.thread_id = tm.thread_id
           JOIN sessions s ON s.session_id = tm.session_id
           LEFT JOIN peers p ON p.instance_id = s.instance_id
          WHERE NOT EXISTS (SELECT 1 FROM thread_events e
                             WHERE e.thread_id = tm.thread_id AND e.kind = 'join' AND e.session_id = tm.session_id)
          ORDER BY tm.joined_at ASC",
        [],
    )?;
    conn.execute(
        "INSERT INTO thread_events (thread_id, workspace_id, kind, actor_kind, actor_id, actor_name, session_id, created_at)
         SELECT tm.thread_id, t.workspace_id, 'leave', 'agent', s.instance_id,
                COALESCE(p.display_name, s.instance_id), tm.session_id, tm.left_at
           FROM thread_members tm
           JOIN threads t ON t.thread_id = tm.thread_id
           JOIN sessions s ON s.session_id = tm.session_id
           LEFT JOIN peers p ON p.instance_id = s.instance_id
          WHERE tm.left_at IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM thread_events e
                             WHERE e.thread_id = tm.thread_id AND e.kind = 'leave' AND e.session_id = tm.session_id)
          ORDER BY tm.left_at ASC",
        [],
    )?;
    Ok(())
}

/// Thread-safe SQLite store.
pub struct Store {
    conn: Mutex<Connection>,
}

impl Store {
    pub fn open(path: &str) -> rusqlite::Result<Self> {
        if path != ":memory:" {
            if let Some(dir) = Path::new(path).parent() {
                if !dir.as_os_str().is_empty() {
                    let _ = std::fs::create_dir_all(dir);
                }
            }
        }
        let conn = Connection::open(path)?;
        // journal_mode returns a row; query it instead of executing.
        let _mode: String = conn.query_row("PRAGMA journal_mode = WAL", [], |r| r.get(0))?;
        conn.execute_batch("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;")?;
        conn.execute_batch(SCHEMA)?;

        ensure_column(&conn, "messages", "author_name", "author_name TEXT NOT NULL DEFAULT ''")?;
        ensure_column(&conn, "messages", "body", "body TEXT NOT NULL DEFAULT ''")?;
        ensure_column(&conn, "messages", "attachments", "attachments TEXT NOT NULL DEFAULT '[]'")?;
        ensure_column(&conn, "messages", "envelope_version", "envelope_version INTEGER NOT NULL DEFAULT 1")?;
        ensure_column(&conn, "sessions", "roles", "roles TEXT NOT NULL DEFAULT '[]'")?;
        ensure_column(&conn, "sessions", "stop_reason", "stop_reason TEXT")?;
        ensure_column(&conn, "sessions", "last_activity_at", "last_activity_at INTEGER NOT NULL DEFAULT 0")?;
        ensure_column(&conn, "claims", "granted_at", "granted_at INTEGER")?;
        ensure_column(&conn, "claims", "thread_id", "thread_id TEXT")?;
        for table in ["peers", "sessions", "threads", "claims"] {
            ensure_column(&conn, table, "workspace_id", "workspace_id TEXT NOT NULL DEFAULT 'default'")?;
        }
        ensure_column(&conn, "threads", "paused_at", "paused_at INTEGER")?;
        ensure_column(&conn, "threads", "runaway_reset_at", "runaway_reset_at INTEGER")?;
        ensure_column(&conn, "peers", "owner_id", "owner_id TEXT")?;
        ensure_column(&conn, "workspaces", "owner_id", "owner_id TEXT")?;
        ensure_column(&conn, "oauth_sessions", "user_id", "user_id TEXT")?;
        ensure_column(&conn, "messages", "message_id", "message_id TEXT")?;
        ensure_column(&conn, "workspace_members", "last_attempt", "last_attempt INTEGER")?;
        ensure_column(&conn, "workspaces", "github_repo_id", "github_repo_id INTEGER")?;
        ensure_column(&conn, "workspaces", "github_installation_id", "github_installation_id INTEGER")?;
        ensure_column(&conn, "workspaces", "github_full_name", "github_full_name TEXT")?;
        ensure_column(&conn, "oauth_sessions", "provider", "provider TEXT")?;
        ensure_column(&conn, "oauth_sessions", "avatar_url", "avatar_url TEXT")?;
        ensure_column(&conn, "oauth_states", "provider", "provider TEXT")?;
        ensure_column(&conn, "oauth_states", "nonce_hash", "nonce_hash TEXT")?;
        ensure_column(&conn, "oauth_states", "code_verifier", "code_verifier TEXT")?;
        ensure_column(&conn, "sessions", "harness", "harness TEXT")?;
        conn.execute_batch(
            r#"
            CREATE INDEX IF NOT EXISTS idx_peers_workspace ON peers(workspace_id);
            CREATE INDEX IF NOT EXISTS idx_threads_workspace ON threads(workspace_id, project_id);
            CREATE INDEX IF NOT EXISTS idx_sessions_workspace ON sessions(workspace_id, project_id);
            CREATE INDEX IF NOT EXISTS idx_workspaces_owner ON workspaces(owner_id);
            CREATE UNIQUE INDEX IF NOT EXISTS idx_workspaces_github_repo ON workspaces(github_repo_id);
            CREATE INDEX IF NOT EXISTS idx_messages_created ON messages(created_at);
            CREATE INDEX IF NOT EXISTS idx_oauth_sessions_user ON oauth_sessions(user_id);
            "#,
        )?;
        migrate_claims_primary_key(&conn)?;
        rebuild_legacy_identity_tables(&conn)?;
        backfill_renamed_columns(&conn)?;
        backfill_thread_events(&conn)?;
        Ok(Self { conn: Mutex::new(conn) })
    }

    pub fn open_in_memory() -> rusqlite::Result<Self> {
        Self::open(":memory:")
    }

    /// Exclusive access to the connection. Never hold the guard across an `.await`.
    pub fn lock(&self) -> MutexGuard<'_, Connection> {
        self.conn.lock().unwrap_or_else(|e| e.into_inner())
    }

    // ------------------------------------------------------------- audit

    pub fn audit(&self, actor: &str, action: &str, detail: Option<&str>) {
        audit(&self.lock(), actor, action, detail);
    }

    pub fn list_audit(&self, limit: usize) -> rusqlite::Result<Vec<AuditRow>> {
        let db = self.lock();
        let mut stmt = db.prepare("SELECT id, ts, actor, action, detail FROM audit ORDER BY id DESC LIMIT ?1")?;
        let rows = stmt
            .query_map([limit as i64], |r| {
                Ok(AuditRow {
                    id: r.get(0)?,
                    ts: r.get(1)?,
                    actor: r.get(2)?,
                    action: r.get(3)?,
                    detail: r.get(4)?,
                })
            })?
            .collect();
        rows
    }

    /// Recent audit events belonging to one workspace. Audit rows carry no
    /// workspace column: peer lifecycle rows name the workspace in their
    /// detail ("{instance} in {workspace}"), and board events (claims,
    /// invites) are acted by a peer instance of the workspace.
    pub fn list_audit_for_workspace(&self, workspace_id: &str, limit: usize) -> rusqlite::Result<Vec<AuditRow>> {
        // Escape LIKE wildcards in the (already authorised) workspace id.
        let pattern = workspace_id.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_");
        let db = self.lock();
        let mut stmt = db.prepare(
            "SELECT a.id, a.ts, a.actor, a.action, a.detail FROM audit a
             WHERE a.detail = ?1
                OR a.detail LIKE '% in ' || ?2 ESCAPE '\\'
                OR a.actor IN (SELECT instance_id FROM peers WHERE workspace_id = ?1)
                OR EXISTS (SELECT 1 FROM peers p WHERE p.workspace_id = ?1
                            AND instr(a.detail, p.instance_id) > 0)
             ORDER BY a.id DESC LIMIT ?3",
        )?;
        let rows = stmt
            .query_map(params![workspace_id, pattern, limit as i64], |r| {
                Ok(AuditRow {
                    id: r.get(0)?,
                    ts: r.get(1)?,
                    actor: r.get(2)?,
                    action: r.get(3)?,
                    detail: r.get(4)?,
                })
            })?
            .collect();
        rows
    }

    // ---------------------------------------------------------- projects

    pub fn upsert_project(&self, project_id: &str, forum_channel_id: &str) -> rusqlite::Result<()> {
        self.lock().execute(
            "INSERT INTO projects (project_id, forum_channel_id, created_at) VALUES (?1, ?2, ?3)
             ON CONFLICT(project_id) DO UPDATE SET forum_channel_id = excluded.forum_channel_id",
            params![project_id, forum_channel_id, now_ms()],
        )?;
        Ok(())
    }

    pub fn get_project(&self, project_id: &str) -> rusqlite::Result<Option<ProjectRow>> {
        self.lock()
            .query_row(
                "SELECT project_id, forum_channel_id, webhook_id, webhook_token FROM projects WHERE project_id = ?1",
                [project_id],
                |r| {
                    Ok(ProjectRow {
                        project_id: r.get(0)?,
                        forum_channel_id: r.get(1)?,
                        webhook_id: r.get(2)?,
                        webhook_token: r.get(3)?,
                    })
                },
            )
            .optional()
    }

    pub fn save_webhook(&self, project_id: &str, webhook_id: &str, webhook_token: &str) -> rusqlite::Result<()> {
        self.lock().execute(
            "UPDATE projects SET webhook_id = ?1, webhook_token = ?2 WHERE project_id = ?3",
            params![webhook_id, webhook_token, project_id],
        )?;
        Ok(())
    }

    pub fn list_projects(&self) -> rusqlite::Result<Vec<(String, String)>> {
        let db = self.lock();
        let mut stmt = db.prepare("SELECT project_id, forum_channel_id FROM projects ORDER BY project_id")?;
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect();
        rows
    }

    // ------------------------------------------------------------- peers

    pub fn issue_peer(
        &self,
        instance_id: &str,
        owner_id: &str,
        display_name: &str,
        secret_hash: &str,
        workspace_id: &str,
    ) -> rusqlite::Result<()> {
        self.lock().execute(
            "INSERT INTO peers (instance_id, owner_id, display_name, secret_hash, created_at, workspace_id)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![instance_id, owner_id, display_name, secret_hash, now_ms(), workspace_id],
        )?;
        Ok(())
    }

    pub fn find_peer_by_secret_hash(&self, secret_hash: &str) -> rusqlite::Result<Option<PeerRow>> {
        self.lock()
            .query_row(
                "SELECT * FROM peers WHERE secret_hash = ?1 AND revoked_at IS NULL",
                [secret_hash],
                peer_from_row,
            )
            .optional()
    }

    pub fn get_peer(&self, instance_id: &str) -> rusqlite::Result<Option<PeerRow>> {
        self.lock()
            .query_row("SELECT * FROM peers WHERE instance_id = ?1", [instance_id], peer_from_row)
            .optional()
    }

    /// Operator listing: workspace id, name (or `owner/repo`), comma-separated member ids.
    pub fn admin_workspaces(&self) -> rusqlite::Result<Vec<(String, String, String)>> {
        let db = self.lock();
        let mut stmt = db.prepare(
            "SELECT w.workspace_id, COALESCE(w.github_full_name, w.name),
                    COALESCE((SELECT group_concat(user_id) FROM workspace_members m WHERE m.workspace_id = w.workspace_id), COALESCE(w.owner_id, ''))
             FROM workspaces w ORDER BY 2",
        )?;
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
        rows.collect()
    }

    pub fn revoke_peer(&self, instance_id: &str) -> rusqlite::Result<bool> {
        let n = self.lock().execute(
            "UPDATE peers SET revoked_at = ?1 WHERE instance_id = ?2 AND revoked_at IS NULL",
            params![now_ms(), instance_id],
        )?;
        Ok(n > 0)
    }

    pub fn list_peers(&self) -> rusqlite::Result<Vec<PeerRow>> {
        let db = self.lock();
        let mut stmt = db.prepare("SELECT * FROM peers ORDER BY created_at")?;
        let rows = stmt.query_map([], peer_from_row)?.collect();
        rows
    }

    pub fn list_peers_for_workspace(&self, workspace_id: &str) -> rusqlite::Result<Vec<PeerRow>> {
        let db = self.lock();
        let mut stmt = db.prepare("SELECT * FROM peers WHERE workspace_id = ?1 ORDER BY created_at")?;
        let rows = stmt.query_map([workspace_id], peer_from_row)?.collect();
        rows
    }

    // -------------------------------------------------------- workspaces

    pub fn create_workspace(
        &self,
        workspace_id: &str,
        name: &str,
        invite_code_hash: &str,
        owner_id: Option<&str>,
    ) -> rusqlite::Result<WorkspaceRow> {
        let created_at = now_ms();
        self.lock().execute(
            "INSERT INTO workspaces (workspace_id, name, invite_code_hash, owner_id, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![workspace_id, name, invite_code_hash, owner_id, created_at],
        )?;
        Ok(WorkspaceRow {
            workspace_id: workspace_id.to_string(),
            name: name.to_string(),
            invite_code_hash: invite_code_hash.to_string(),
            owner_id: owner_id.map(str::to_string),
            created_at,
            github_repo_id: None,
            github_installation_id: None,
            github_full_name: None,
        })
    }

    pub fn find_workspace_by_invite_code_hash(&self, hash: &str) -> rusqlite::Result<Option<WorkspaceRow>> {
        self.lock()
            .query_row("SELECT * FROM workspaces WHERE invite_code_hash = ?1", [hash], workspace_from_row)
            .optional()
    }

    pub fn get_workspace(&self, workspace_id: &str) -> rusqlite::Result<Option<WorkspaceRow>> {
        self.lock()
            .query_row("SELECT * FROM workspaces WHERE workspace_id = ?1", [workspace_id], workspace_from_row)
            .optional()
    }

    pub fn list_workspaces_for_owner(&self, user_id: &str) -> rusqlite::Result<Vec<WorkspaceRow>> {
        let db = self.lock();
        let mut stmt = db.prepare(
            "SELECT * FROM workspaces WHERE owner_id = ?1 ORDER BY created_at, workspace_id",
        )?;
        let rows = stmt.query_map([user_id], workspace_from_row)?.collect();
        rows
    }

    pub fn set_workspace_owner(&self, workspace_id: &str, owner_id: &str) -> rusqlite::Result<bool> {
        let n = self.lock().execute(
            "UPDATE workspaces SET owner_id = ?1 WHERE workspace_id = ?2",
            params![owner_id, workspace_id],
        )?;
        Ok(n > 0)
    }

    pub fn rotate_workspace_invite(&self, workspace_id: &str, invite_code_hash: &str) -> rusqlite::Result<bool> {
        let n = self.lock().execute(
            "UPDATE workspaces SET invite_code_hash = ?1 WHERE workspace_id = ?2",
            params![invite_code_hash, workspace_id],
        )?;
        Ok(n > 0)
    }

    // ----------------------------------------------------- GitHub workspaces

    /// Makes `user_id`'s memberships equal `grants` in one transaction.
    ///
    /// Every granted repository gets its workspace upserted by repository id (a rename only updates
    /// the name) and a membership stamped as checked now. With `complete`, memberships (and live peers)
    /// in GitHub workspaces absent from `grants` are removed; an incomplete listing never removes.
    pub fn sync_github_memberships(
        &self,
        user_id: &str,
        grants: &[RepoGrant],
        complete: bool,
    ) -> rusqlite::Result<SyncOutcome> {
        let db = self.lock();
        let tx = db.unchecked_transaction()?;
        let now = now_ms();
        let mut keep: HashSet<String> = HashSet::new();
        for g in grants {
            let workspace_id = github_workspace_id(g.repo_id);
            // The invite hash is a placeholder no SHA-256 hex digest can equal, so it can never be redeemed.
            tx.execute(
                "INSERT INTO workspaces
                   (workspace_id, name, invite_code_hash, owner_id, created_at,
                    github_repo_id, github_installation_id, github_full_name)
                 VALUES (?1, ?2, ?3, NULL, ?4, ?5, ?6, ?2)
                 ON CONFLICT(workspace_id) DO UPDATE SET
                   name = excluded.name,
                   github_repo_id = excluded.github_repo_id,
                   github_installation_id = excluded.github_installation_id,
                   github_full_name = excluded.github_full_name",
                params![workspace_id, g.full_name, format!("github:{}", g.repo_id), now, g.repo_id, g.installation_id],
            )?;
            tx.execute(
                "INSERT INTO workspace_members (workspace_id, user_id, permission, checked_at)
                 VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(workspace_id, user_id) DO UPDATE SET
                   permission = excluded.permission, checked_at = excluded.checked_at, last_attempt = NULL",
                params![workspace_id, user_id, g.permission, now],
            )?;
            keep.insert(workspace_id);
        }
        let mut outcome = SyncOutcome::default();
        if complete {
            let mut stmt = tx.prepare(
                "SELECT workspace_id FROM workspace_members WHERE user_id = ?1
                 UNION
                 SELECT p.workspace_id FROM peers p JOIN workspaces w ON w.workspace_id = p.workspace_id
                  WHERE p.owner_id = ?1 AND w.github_repo_id IS NOT NULL AND p.revoked_at IS NULL",
            )?;
            let known = stmt.query_map([user_id], |r| r.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
            drop(stmt);
            for workspace_id in known.into_iter().filter(|w| !keep.contains(w)) {
                outcome.revoked_instances.extend(revoke_user_peers(&tx, &workspace_id, user_id, now)?);
                tx.execute(
                    "DELETE FROM workspace_members WHERE workspace_id = ?1 AND user_id = ?2",
                    params![workspace_id, user_id],
                )?;
                outcome.removed_workspaces.push(workspace_id);
            }
        }
        tx.commit()?;
        Ok(outcome)
    }

    pub fn get_member(&self, workspace_id: &str, user_id: &str) -> rusqlite::Result<Option<MemberRow>> {
        self.lock()
            .query_row(
                "SELECT permission, checked_at FROM workspace_members WHERE workspace_id = ?1 AND user_id = ?2",
                params![workspace_id, user_id],
                |r| Ok(MemberRow { permission: r.get(0)?, checked_at: r.get(1)? }),
            )
            .optional()
    }

    /// Records that GitHub confirmed the membership just now.
    pub fn touch_member(&self, workspace_id: &str, user_id: &str, permission: &str, now: i64) -> rusqlite::Result<()> {
        self.lock().execute(
            "UPDATE workspace_members SET permission = ?3, checked_at = ?4, last_attempt = NULL WHERE workspace_id = ?1 AND user_id = ?2",
            params![workspace_id, user_id, permission, now],
        )?;
        Ok(())
    }

    /// Notes that a verification of this member was attempted without a conclusive "still a member",
    /// so the sweep can back off.
    pub fn record_attempt(&self, workspace_id: &str, user_id: &str, now: i64) -> rusqlite::Result<()> {
        self.lock().execute(
            "UPDATE workspace_members SET last_attempt = ?3 WHERE workspace_id = ?1 AND user_id = ?2",
            params![workspace_id, user_id, now],
        )?;
        Ok(())
    }

    /// Removes one membership and revokes the user's live peers in that workspace.
    pub fn revoke_member(&self, workspace_id: &str, user_id: &str) -> rusqlite::Result<Vec<String>> {
        let db = self.lock();
        let tx = db.unchecked_transaction()?;
        let ids = revoke_user_peers(&tx, workspace_id, user_id, now_ms())?;
        tx.execute(
            "DELETE FROM workspace_members WHERE workspace_id = ?1 AND user_id = ?2",
            params![workspace_id, user_id],
        )?;
        tx.commit()?;
        Ok(ids)
    }

    /// Removes every membership of a workspace and revokes all of its live peers.
    pub fn revoke_workspace_access(&self, workspace_id: &str) -> rusqlite::Result<Vec<String>> {
        let db = self.lock();
        let tx = db.unchecked_transaction()?;
        let mut stmt = tx.prepare("SELECT instance_id FROM peers WHERE workspace_id = ?1 AND revoked_at IS NULL")?;
        let ids = stmt.query_map([workspace_id], |r| r.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
        drop(stmt);
        tx.execute(
            "UPDATE peers SET revoked_at = ?2 WHERE workspace_id = ?1 AND revoked_at IS NULL",
            params![workspace_id, now_ms()],
        )?;
        tx.execute("DELETE FROM workspace_members WHERE workspace_id = ?1", [workspace_id])?;
        tx.commit()?;
        Ok(ids)
    }

    /// Every known GitHub workspace (repo id + installation), for collaborator discovery:
    /// a user can reach a private repo owned by someone else without that repo's
    /// installation appearing in their own `/user/installations` listing.
    pub fn list_known_github_workspaces(&self) -> rusqlite::Result<Vec<WorkspaceRow>> {
        let db = self.lock();
        let mut stmt = db.prepare(
            "SELECT * FROM workspaces WHERE github_repo_id IS NOT NULL ORDER BY github_full_name COLLATE NOCASE, workspace_id",
        )?;
        let rows = stmt.query_map([], workspace_from_row)?.collect();
        rows
    }

    /// Inserts or refreshes one membership without touching the user's other
    /// memberships (used when collaborator discovery grants access to a repo
    /// whose installation the user's own listing cannot surface).
    pub fn upsert_member(&self, workspace_id: &str, user_id: &str, permission: &str) -> rusqlite::Result<()> {
        self.lock().execute(
            "INSERT INTO workspace_members (workspace_id, user_id, permission, checked_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(workspace_id, user_id) DO UPDATE SET
               permission = excluded.permission, checked_at = excluded.checked_at, last_attempt = NULL",
            params![workspace_id, user_id, permission, now_ms()],
        )?;
        Ok(())
    }

    /// GitHub workspaces `user_id` belongs to, with permission and last confirmation, by repository name.
    pub fn list_github_workspaces_for_user(&self, user_id: &str) -> rusqlite::Result<Vec<(WorkspaceRow, String, i64)>> {
        let db = self.lock();
        let mut stmt = db.prepare(
            "SELECT w.*, m.permission AS member_permission, m.checked_at AS member_checked_at
               FROM workspace_members m JOIN workspaces w ON w.workspace_id = m.workspace_id
              WHERE m.user_id = ?1 ORDER BY w.github_full_name COLLATE NOCASE, w.workspace_id",
        )?;
        let rows = stmt
            .query_map([user_id], |r| {
                Ok((workspace_from_row(r)?, r.get::<_, String>("member_permission")?, r.get::<_, i64>("member_checked_at")?))
            })?
            .collect();
        rows
    }

    /// Members last confirmed before `before` who still hold a live peer, oldest first, skipping those
    /// whose last verification attempt was after `attempted_before` (backoff).
    pub fn list_stale_members(
        &self,
        before: i64,
        attempted_before: i64,
        limit: usize,
    ) -> rusqlite::Result<Vec<(String, String)>> {
        let db = self.lock();
        let mut stmt = db.prepare(
            "SELECT m.workspace_id, m.user_id FROM workspace_members m
              WHERE m.checked_at < ?1 AND (m.last_attempt IS NULL OR m.last_attempt < ?3)
                AND EXISTS (SELECT 1 FROM peers p WHERE p.workspace_id = m.workspace_id
                              AND p.owner_id = m.user_id AND p.revoked_at IS NULL)
              ORDER BY m.checked_at, m.workspace_id, m.user_id LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![before, limit as i64, attempted_before], |r| Ok((r.get(0)?, r.get(1)?)))?.collect();
        rows
    }

    /// Instance ids of `user_id`'s live peers in a workspace.
    pub fn live_peer_ids(&self, workspace_id: &str, user_id: &str) -> rusqlite::Result<Vec<String>> {
        let db = self.lock();
        let mut stmt = db.prepare(
            "SELECT instance_id FROM peers WHERE workspace_id = ?1 AND owner_id = ?2 AND revoked_at IS NULL",
        )?;
        let rows = stmt.query_map(params![workspace_id, user_id], |r| r.get(0))?.collect();
        rows
    }

    // ------------------------------------------------------------- oauth

    pub fn create_oauth_state(&self, new: &NewOAuthState<'_>) -> rusqlite::Result<()> {
        self.lock().execute(
            "INSERT INTO oauth_states (state, kind, workspace_id, provider, nonce_hash, code_verifier, expires_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![new.state, new.kind, new.workspace_id, new.provider, new.nonce_hash, new.code_verifier, new.expires_at],
        )?;
        Ok(())
    }

    /// Like [`Self::create_oauth_state`], but refuses (`Ok(false)`) while `max_pending` states exist.
    pub fn create_oauth_state_capped(&self, new: &NewOAuthState<'_>, max_pending: i64) -> rusqlite::Result<bool> {
        let db = self.lock();
        let pending: i64 = db.query_row("SELECT COUNT(*) FROM oauth_states", [], |r| r.get(0))?;
        if pending >= max_pending {
            return Ok(false);
        }
        db.execute(
            "INSERT INTO oauth_states (state, kind, workspace_id, provider, nonce_hash, code_verifier, expires_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![new.state, new.kind, new.workspace_id, new.provider, new.nonce_hash, new.code_verifier, new.expires_at],
        )?;
        Ok(true)
    }

    /// One-shot: deletes the state and returns it only if it had not expired at `now`.
    ///
    /// Legacy rows with a NULL (or unsupported) provider were issued for the
    /// removed Discord provider. They are treated as invalid here — the row
    /// is still consumed/deleted, but `None` is returned so the callback
    /// fails as an unknown/expired state and the user simply signs in again
    /// with GitHub or Google.
    pub fn consume_oauth_state(&self, state: &str, now: i64) -> rusqlite::Result<Option<OAuthStateRow>> {
        let db = self.lock();
        let row = db
            .query_row(
                "SELECT state, kind, workspace_id, provider, nonce_hash, code_verifier, expires_at
                 FROM oauth_states WHERE state = ?1",
                [state],
                |r| {
                    Ok(OAuthStateRow {
                        state: r.get(0)?,
                        kind: r.get(1)?,
                        workspace_id: r.get(2)?,
                        provider: r.get::<_, Option<String>>(3)?.unwrap_or_default(),
                        nonce_hash: r.get(4)?,
                        code_verifier: r.get(5)?,
                        expires_at: r.get(6)?,
                    })
                },
            )
            .optional()?;
        if row.is_some() {
            db.execute("DELETE FROM oauth_states WHERE state = ?1", [state])?;
        }
        Ok(row.filter(|s| s.expires_at > now && matches!(s.provider.as_str(), "github" | "google")))
    }

    pub fn purge_expired_oauth_states(&self, now: i64) -> rusqlite::Result<usize> {
        self.lock().execute("DELETE FROM oauth_states WHERE expires_at <= ?1", [now])
    }

    // ------------------------------------------------------- device codes

    /// Records a freshly started device sign-in. `code` is the short human
    /// code; it is stored as given (it grants nothing without a browser
    /// session that agrees to it) and is unique.
    pub fn create_device_code(&self, new: &NewDeviceCode<'_>) -> rusqlite::Result<()> {
        self.lock().execute(
            "INSERT INTO device_codes (device_id, code, status, created_at, expires_at)
             VALUES (?1, ?2, 'pending', ?3, ?4)",
            params![new.device_id, new.code, new.created_at, new.expires_at],
        )?;
        Ok(())
    }

    pub fn get_device_code(&self, device_id: &str) -> rusqlite::Result<Option<DeviceCodeRow>> {
        let db = self.lock();
        read_device_code(&db, "device_id", device_id)
    }

    pub fn get_device_code_by_code(&self, code: &str) -> rusqlite::Result<Option<DeviceCodeRow>> {
        let db = self.lock();
        read_device_code(&db, "code", code)
    }

    /// Binds an approved peer to a still-pending, unexpired code.
    ///
    /// Returns `Ok(false)` when the code is unknown, expired, or already
    /// approved — an approval must never overwrite an earlier one.
    pub fn approve_device_code(&self, args: ApproveDeviceCode<'_>) -> rusqlite::Result<bool> {
        let db = self.lock();
        let changed = db.execute(
            "UPDATE device_codes
                SET status = 'approved', user_id = ?2, workspace_id = ?3,
                    instance_id = ?4, peer_secret = ?5
              WHERE code = ?1 AND status = 'pending' AND expires_at > ?6",
            params![
                args.code,
                args.user_id,
                args.workspace_id,
                args.instance_id,
                args.peer_secret,
                args.now
            ],
        )?;
        Ok(changed == 1)
    }

    /// Hands the peer secret over exactly once: the row flips to `claimed` and
    /// the secret is erased in the same statement.
    pub fn claim_device_code(&self, device_id: &str, now: i64) -> rusqlite::Result<Option<DeviceCodeRow>> {
        let db = self.lock();
        let row = read_device_code(&db, "device_id", device_id)?;
        let Some(row) = row else { return Ok(None) };
        if row.status != "approved" || row.expires_at <= now {
            return Ok(Some(row));
        }
        db.execute(
            "UPDATE device_codes SET status = 'claimed', peer_secret = NULL, claimed_at = ?2
              WHERE device_id = ?1 AND status = 'approved'",
            params![device_id, now],
        )?;
        Ok(Some(row))
    }

    pub fn purge_expired_device_codes(&self, now: i64) -> rusqlite::Result<usize> {
        self.lock().execute("DELETE FROM device_codes WHERE expires_at <= ?1", [now])
    }

    pub fn create_oauth_session(&self, new: &NewOAuthSession<'_>) -> rusqlite::Result<()> {
        self.lock().execute(
            "INSERT INTO oauth_sessions
               (session_token_hash, user_id, provider, username, display_name, avatar, avatar_url,
                created_at, expires_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                new.session_token_hash,
                new.identity,
                new.provider,
                new.username,
                new.display_name,
                new.avatar,
                new.avatar_url,
                now_ms(),
                new.expires_at
            ],
        )?;
        Ok(())
    }

    /// Returns the session only if it has not expired at `now`.
    ///
    /// Legacy rows with a NULL (or unsupported, i.e. removed-provider)
    /// `provider` are treated as expired: the `provider IN (...)` filter
    /// excludes them, so login-required paths fail naturally and the user
    /// signs in again with GitHub or Google. Only rows whose provider
    /// column says `github`/`google` resolve.
    pub fn get_oauth_session(&self, session_token_hash: &str, now: i64) -> rusqlite::Result<Option<OAuthSessionRow>> {
        self.lock()
            .query_row(
                "SELECT session_token_hash, user_id, username, display_name, avatar, created_at, expires_at,
                        provider, avatar_url
                 FROM oauth_sessions WHERE session_token_hash = ?1 AND expires_at > ?2 AND provider IN ('github', 'google')",
                params![session_token_hash, now],
                |r| {
                    Ok(OAuthSessionRow {
                        session_token_hash: r.get(0)?,
                        user_id: r.get(1)?,
                        username: r.get(2)?,
                        display_name: r.get(3)?,
                        avatar: r.get(4)?,
                        created_at: r.get(5)?,
                        expires_at: r.get(6)?,
                        provider: r.get(7)?,
                        avatar_url: r.get(8)?,
                    })
                },
            )
            .optional()
    }

    pub fn delete_oauth_session(&self, session_token_hash: &str) -> rusqlite::Result<bool> {
        let n = self
            .lock()
            .execute("DELETE FROM oauth_sessions WHERE session_token_hash = ?1", [session_token_hash])?;
        Ok(n > 0)
    }

    pub fn purge_expired_oauth_sessions(&self, now: i64) -> rusqlite::Result<usize> {
        self.lock().execute("DELETE FROM oauth_sessions WHERE expires_at <= ?1", [now])
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tables(store: &Store) -> Vec<String> {
        let db = store.lock();
        let mut stmt = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").unwrap();
        let rows = stmt.query_map([], |r| r.get::<_, String>(0)).unwrap().collect::<Result<Vec<_>, _>>().unwrap();
        rows
    }

    fn columns(db: &Connection, table: &str) -> Vec<String> {
        let mut stmt = db.prepare(&format!("PRAGMA table_info({table})")).unwrap();
        let rows = stmt.query_map([], |r| r.get::<_, String>("name")).unwrap().collect::<Result<Vec<_>, _>>().unwrap();
        rows
    }

    #[test]
    fn schema_has_all_tables_and_columns() {
        let store = Store::open_in_memory().unwrap();
        let names = tables(&store);
        for t in [
            "workspaces", "peers", "projects", "sessions", "threads", "thread_members", "messages",
            "deliveries", "invites", "claims", "claim_queue", "audit", "oauth_states", "oauth_sessions", "workspace_members",
            "thread_events",
        ] {
            assert!(names.iter().any(|n| n == t), "missing table {t}");
        }
        let db = store.lock();
        assert_eq!(
            columns(&db, "workspaces"),
            [
                "workspace_id", "name", "invite_code_hash", "owner_id", "created_at",
                "github_repo_id", "github_installation_id", "github_full_name"
            ]
        );
        assert_eq!(columns(&db, "workspace_members"), ["workspace_id", "user_id", "permission", "checked_at", "last_attempt"]);
        assert_eq!(
            columns(&db, "oauth_sessions"),
            [
                "session_token_hash", "user_id", "username", "display_name", "avatar", "created_at",
                "expires_at", "provider", "avatar_url"
            ]
        );
        assert_eq!(
            columns(&db, "oauth_states"),
            ["state", "kind", "workspace_id", "expires_at", "provider", "nonce_hash", "code_verifier"]
        );
        assert!(columns(&db, "messages").contains(&"to".to_string()));
        assert!(columns(&db, "messages").contains(&"message_id".to_string()));
    }

    #[test]
    fn claims_primary_key_is_workspace_scoped() {
        let store = Store::open_in_memory().unwrap();
        let db = store.lock();
        let ins = |ws: &str| {
            db.execute(
                "INSERT INTO claims (workspace_id, resource, project_id, session_id, expires_at) VALUES (?1,'r','p','s',1)",
                [ws],
            )
        };
        assert!(ins("a").is_ok());
        assert!(ins("b").is_ok());
        assert!(ins("a").is_err());
    }

    #[test]
    fn wal_and_pragmas_on_file_db() {
        let dir = tempdir();
        let path = dir.join("nested").join("board.db");
        let store = Store::open(path.to_str().unwrap()).unwrap();
        let db = store.lock();
        let mode: String = db.query_row("PRAGMA journal_mode", [], |r| r.get(0)).unwrap();
        assert_eq!(mode, "wal");
        let timeout: i64 = db.query_row("PRAGMA busy_timeout", [], |r| r.get(0)).unwrap();
        assert_eq!(timeout, 5000);
        let fk: i64 = db.query_row("PRAGMA foreign_keys", [], |r| r.get(0)).unwrap();
        assert_eq!(fk, 1);
    }

    fn tempdir() -> std::path::PathBuf {
        let p = std::env::temp_dir().join(format!("coordinate-store-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    #[test]
    fn legacy_database_upgrades_in_place() {
        let dir = tempdir();
        let path = dir.join("legacy.db");
        {
            let c = Connection::open(&path).unwrap();
            c.execute_batch(
                r#"
                CREATE TABLE workspaces (workspace_id TEXT PRIMARY KEY, name TEXT NOT NULL,
                  invite_code_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);
                INSERT INTO workspaces VALUES ('ws_old','Old','h1',5);
                CREATE TABLE peers (instance_id TEXT PRIMARY KEY, owner_discord_id TEXT NOT NULL,
                  display_name TEXT NOT NULL, secret_hash TEXT NOT NULL, created_at INTEGER NOT NULL, revoked_at INTEGER);
                INSERT INTO peers VALUES ('inst_1','u1','Ann','sh',1,NULL);
                CREATE TABLE sessions (session_id TEXT PRIMARY KEY, instance_id TEXT NOT NULL, project_id TEXT NOT NULL,
                  branch TEXT, head_commit TEXT, state TEXT NOT NULL DEFAULT 'active', last_seen INTEGER NOT NULL, created_at INTEGER NOT NULL);
                CREATE TABLE messages (discord_message_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, author_kind TEXT NOT NULL,
                  author_id TEXT NOT NULL, type TEXT NOT NULL, "to" TEXT NOT NULL DEFAULT 'all', refs TEXT NOT NULL DEFAULT '[]',
                  reply_needed INTEGER NOT NULL DEFAULT 1, reply_to TEXT, created_at INTEGER NOT NULL);
                CREATE TABLE claims (resource TEXT NOT NULL, project_id TEXT NOT NULL, session_id TEXT NOT NULL,
                  expires_at INTEGER NOT NULL, PRIMARY KEY (resource, project_id));
                INSERT INTO claims VALUES ('file.rs','p','s1',999);
                "#,
            )
            .unwrap();
        }
        let store = Store::open(path.to_str().unwrap()).unwrap();
        let db = store.lock();
        assert!(columns(&db, "workspaces").contains(&"owner_id".to_string()));
        assert!(columns(&db, "peers").contains(&"owner_id".to_string()));
        assert!(columns(&db, "messages").contains(&"message_id".to_string()));
        assert!(columns(&db, "peers").contains(&"workspace_id".to_string()));
        assert!(columns(&db, "sessions").contains(&"roles".to_string()));
        assert!(columns(&db, "sessions").contains(&"stop_reason".to_string()));
        assert!(columns(&db, "sessions").contains(&"last_activity_at".to_string()));
        assert!(columns(&db, "threads").contains(&"paused_at".to_string()), "threads.paused_at");
        for c in ["author_name", "body", "attachments", "envelope_version"] {
            assert!(columns(&db, "messages").contains(&c.to_string()), "messages.{c}");
        }
        // Existing rows are preserved and defaulted.
        let ws: String = db.query_row("SELECT name FROM workspaces WHERE workspace_id='ws_old'", [], |r| r.get(0)).unwrap();
        assert_eq!(ws, "Old");
        let peer_ws: String = db.query_row("SELECT workspace_id FROM peers WHERE instance_id='inst_1'", [], |r| r.get(0)).unwrap();
        assert_eq!(peer_ws, "default");
        // Legacy owner column copied into the renamed column.
        let peer_owner: String = db.query_row("SELECT owner_id FROM peers WHERE instance_id='inst_1'", [], |r| r.get(0)).unwrap();
        assert_eq!(peer_owner, "u1");
        // Claims rebuilt with the workspace-scoped key, rows kept.
        let (cws, exp): (String, i64) = db
            .query_row("SELECT workspace_id, expires_at FROM claims WHERE resource='file.rs'", [], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap();
        assert_eq!((cws.as_str(), exp), ("default", 999));
        db.execute(
            "INSERT INTO claims (workspace_id, resource, project_id, session_id, expires_at) VALUES ('other','file.rs','p','s2',1)",
            [],
        )
        .unwrap();
        drop(db);
        // Re-opening is idempotent.
        drop(store);
        Store::open(path.to_str().unwrap()).unwrap();
    }

    #[test]
    fn peers_and_workspaces_crud() {
        let store = Store::open_in_memory().unwrap();
        let ws = store.create_workspace("ws_1", "Acme", "invhash", Some("user-1")).unwrap();
        assert_eq!(ws.owner_id.as_deref(), Some("user-1"));
        assert!(store.create_workspace("ws_2", "Dup", "invhash", None).is_err(), "invite hash is unique");
        store.create_workspace("ws_2", "Other", "inv2", Some("user-2")).unwrap();
        store.create_workspace("ws_3", "Anon", "inv3", None).unwrap();

        assert_eq!(store.get_workspace("ws_1").unwrap().unwrap().name, "Acme");
        assert_eq!(store.find_workspace_by_invite_code_hash("inv2").unwrap().unwrap().workspace_id, "ws_2");
        assert!(store.get_workspace("nope").unwrap().is_none());

        let mine = store.list_workspaces_for_owner("user-1").unwrap();
        assert_eq!(mine.len(), 1);
        assert_eq!(mine[0].workspace_id, "ws_1");
        assert!(store.list_workspaces_for_owner("ghost").unwrap().is_empty());

        assert!(store.set_workspace_owner("ws_1", "user-9").unwrap());
        assert!(!store.set_workspace_owner("missing", "g").unwrap());
        assert_eq!(store.get_workspace("ws_1").unwrap().unwrap().owner_id.as_deref(), Some("user-9"));

        store.issue_peer("inst_a", "user-1", "Ann", "hash_a", "ws_1").unwrap();
        assert_eq!(store.find_peer_by_secret_hash("hash_a").unwrap().unwrap().instance_id, "inst_a");
        assert!(store.find_peer_by_secret_hash("zzz").unwrap().is_none());
        assert_eq!(store.get_peer("inst_a").unwrap().unwrap().workspace_id, "ws_1");
        assert_eq!(store.list_peers().unwrap().len(), 1);
        assert_eq!(store.list_peers_for_workspace("ws_2").unwrap().len(), 0);
        assert!(store.revoke_peer("inst_a").unwrap());
        assert!(!store.revoke_peer("inst_a").unwrap());
        assert!(store.find_peer_by_secret_hash("hash_a").unwrap().is_none(), "revoked peers cannot authenticate");
    }

    fn new_state<'a>(state: &'a str, kind: &'a str, ws: Option<&'a str>, expires_at: i64) -> NewOAuthState<'a> {
        NewOAuthState {
            state,
            kind,
            workspace_id: ws,
            provider: "github",
            nonce_hash: "nh",
            code_verifier: Some("verifier"),
            expires_at,
        }
    }

    #[test]
    fn pending_oauth_states_are_capped() {
        let store = Store::open_in_memory().unwrap();
        assert!(store.create_oauth_state_capped(&new_state("s1", "login", None, 2_000), 2).unwrap());
        assert!(store.create_oauth_state_capped(&new_state("s2", "login", None, 2_000), 2).unwrap());
        assert!(!store.create_oauth_state_capped(&new_state("s3", "login", None, 2_000), 2).unwrap());
        assert!(store.consume_oauth_state("s3", 1_000).unwrap().is_none());
        assert!(store.consume_oauth_state("s1", 1_000).unwrap().is_some());
        assert!(store.create_oauth_state_capped(&new_state("s3", "login", None, 2_000), 2).unwrap());
    }

    #[test]
    fn oauth_states_are_single_use_and_expire() {
        let store = Store::open_in_memory().unwrap();
        store.create_oauth_state(&new_state("s1", "login", None, 2_000)).unwrap();
        store.create_oauth_state(&new_state("s2", "bind", Some("ws_1"), 2_000)).unwrap();
        store.create_oauth_state(&new_state("s3", "login", None, 500)).unwrap();

        let s2 = store.consume_oauth_state("s2", 1_000).unwrap().unwrap();
        assert_eq!((s2.kind.as_str(), s2.workspace_id.as_deref()), ("bind", Some("ws_1")));
        assert_eq!(
            (s2.provider.as_str(), s2.nonce_hash.as_deref(), s2.code_verifier.as_deref()),
            ("github", Some("nh"), Some("verifier"))
        );
        assert!(store.consume_oauth_state("s2", 1_000).unwrap().is_none(), "single use");
        assert!(store.consume_oauth_state("s3", 1_000).unwrap().is_none(), "expired");
        assert!(store.consume_oauth_state("s3", 1_000).unwrap().is_none(), "expired state is also deleted");
        assert!(store.consume_oauth_state("unknown", 1_000).unwrap().is_none());
        assert_eq!(store.purge_expired_oauth_states(3_000).unwrap(), 1);
    }

    fn new_session<'a>(hash: &'a str, identity: &'a str, expires_at: i64) -> NewOAuthSession<'a> {
        NewOAuthSession {
            session_token_hash: hash,
            identity,
            provider: "github",
            username: "ann",
            display_name: "Ann A",
            avatar: None,
            avatar_url: Some("https://a.example/x.png"),
            expires_at,
        }
    }

    #[test]
    fn oauth_sessions_lifecycle() {
        let store = Store::open_in_memory().unwrap();
        store.create_oauth_session(&new_session("h1", "github:1", now_ms() + 60_000)).unwrap();
        store.create_oauth_session(&new_session("h2", "github:2", now_ms() - 1)).unwrap();
        let s = store.get_oauth_session("h1", now_ms()).unwrap().unwrap();
        assert_eq!((s.user_id.as_str(), s.username.as_str(), s.provider.as_str()), ("github:1", "ann", "github"));
        assert_eq!(s.avatar_url.as_deref(), Some("https://a.example/x.png"));
        assert!(store.get_oauth_session("h2", now_ms()).unwrap().is_none(), "expired");
        assert!(store.get_oauth_session("nope", now_ms()).unwrap().is_none());
        assert_eq!(store.purge_expired_oauth_sessions(now_ms()).unwrap(), 1);
        assert!(store.delete_oauth_session("h1").unwrap());
        assert!(!store.delete_oauth_session("h1").unwrap());
    }

    #[test]
    fn legacy_oauth_rows_with_null_provider_are_invalid() {
        // Rows predating the provider column have provider = NULL. They were
        // issued for the removed Discord provider, so they must not resolve:
        // get_oauth_session returns None (login-required paths fail naturally)
        // and consume_oauth_state returns None. Only rows whose provider
        // column says github/google resolve.
        let dir = tempdir();
        let path = dir.join("legacy-oauth.db");
        {
            let c = Connection::open(&path).unwrap();
            c.execute_batch(
                r#"
                CREATE TABLE oauth_states (state TEXT PRIMARY KEY, kind TEXT NOT NULL, workspace_id TEXT, expires_at INTEGER NOT NULL);
                INSERT INTO oauth_states VALUES ('old-state','login',NULL,9999999999999);
                CREATE TABLE oauth_sessions (session_token_hash TEXT PRIMARY KEY, discord_user_id TEXT NOT NULL,
                  username TEXT NOT NULL, display_name TEXT NOT NULL, avatar TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
                INSERT INTO oauth_sessions VALUES ('h','1234567890','alice','Alice','abc',1,9999999999999);
                "#,
            )
            .unwrap();
        }
        let store = Store::open(path.to_str().unwrap()).unwrap();
        assert!(store.get_oauth_session("h", 0).unwrap().is_none(), "NULL provider session is invalid");
        assert!(store.consume_oauth_state("old-state", 0).unwrap().is_none(), "NULL provider state is invalid");
        // The legacy identity column was copied into user_id and the table
        // was rebuilt without it, so new inserts write user_id only.
        {
            let db = store.lock();
            let uid: String = db.query_row("SELECT user_id FROM oauth_sessions WHERE session_token_hash='h'", [], |r| r.get(0)).unwrap();
            assert_eq!(uid, "1234567890");
            assert!(!columns(&db, "oauth_sessions").contains(&"discord_user_id".to_string()));
        }
        store
            .create_oauth_session(&NewOAuthSession {
                session_token_hash: "h2",
                identity: "github:42",
                provider: "github",
                username: "bob",
                display_name: "Bob",
                avatar: None,
                avatar_url: None,
                expires_at: 9_999_999_999_999,
            })
            .unwrap();
        assert!(store.get_oauth_session("h2", 0).unwrap().is_some(), "new session inserts on a rebuilt legacy table");
        // Reopening is idempotent.
        drop(store);
        Store::open(path.to_str().unwrap()).unwrap();
    }

    #[test]
    fn legacy_workspaces_gain_github_columns_and_keep_working() {
        let dir = tempdir();
        let path = dir.join("pre-github.db");
        {
            let c = Connection::open(&path).unwrap();
            c.execute_batch(
                r#"
                CREATE TABLE workspaces (workspace_id TEXT PRIMARY KEY, name TEXT NOT NULL,
                  invite_code_hash TEXT NOT NULL UNIQUE, owner_discord_id TEXT, discord_guild_id TEXT, created_at INTEGER NOT NULL);
                INSERT INTO workspaces VALUES ('ws_old','Old','h1','1234567890','g1',5);
                INSERT INTO workspaces VALUES ('ws_old2','Old2','h2',NULL,NULL,6);
                CREATE TABLE peers (instance_id TEXT PRIMARY KEY, owner_discord_id TEXT NOT NULL, display_name TEXT NOT NULL,
                  secret_hash TEXT NOT NULL, created_at INTEGER NOT NULL, revoked_at INTEGER, workspace_id TEXT NOT NULL DEFAULT 'default');
                INSERT INTO peers VALUES ('inst_1','1234567890','Ann','sh',1,NULL,'ws_old');
                "#,
            )
            .unwrap();
        }
        let store = Store::open(path.to_str().unwrap()).unwrap();
        {
            let db = store.lock();
            for c in ["github_repo_id", "github_installation_id", "github_full_name"] {
                assert!(columns(&db, "workspaces").contains(&c.to_string()), "workspaces.{c}");
            }
            assert!(columns(&db, "workspace_members").contains(&"checked_at".to_string()));
        }
        // Existing rows are intact, owner lookups still work, GitHub fields default to NULL
        // (several NULLs coexist under the unique repository index).
        let old = store.get_workspace("ws_old").unwrap().unwrap();
        assert_eq!((old.name.as_str(), old.owner_id.as_deref(), old.github_repo_id), ("Old", Some("1234567890"), None));
        assert!(store.get_workspace("ws_old2").unwrap().unwrap().github_full_name.is_none());
        assert_eq!(store.list_workspaces_for_owner("1234567890").unwrap().len(), 1);
        assert!(store.find_peer_by_secret_hash("sh").unwrap().is_some());
        // The peers table was rebuilt without the legacy NOT NULL column:
        // new peers insert with owner_id only, and the old peer survives.
        {
            let db = store.lock();
            assert!(!columns(&db, "peers").contains(&"owner_discord_id".to_string()));
            let owner: String = db.query_row("SELECT owner_id FROM peers WHERE instance_id='inst_1'", [], |r| r.get(0)).unwrap();
            assert_eq!(owner, "1234567890");
        }
        store.issue_peer("inst_2", "github:1", "New", "sh2", "ws_old").unwrap();
        assert_eq!(store.find_peer_by_secret_hash("sh2").unwrap().unwrap().owner_id, "github:1");
        // GitHub workspaces coexist with legacy ones.
        let grant = RepoGrant { repo_id: 99, installation_id: 7, full_name: "o/r".into(), permission: "push".into() };
        store.sync_github_memberships("github:1", &[grant], true).unwrap();
        assert_eq!(store.get_workspace("gh_99").unwrap().unwrap().github_repo_id, Some(99));
        assert_eq!(store.list_workspaces_for_owner("1234567890").unwrap().len(), 1);
        drop(store);
        // Re-opening is idempotent and keeps the data.
        let store = Store::open(path.to_str().unwrap()).unwrap();
        assert_eq!(store.get_member("gh_99", "github:1").unwrap().unwrap().permission, "push");
    }

    fn grant(repo_id: i64, installation_id: i64, full_name: &str, permission: &str) -> RepoGrant {
        RepoGrant { repo_id, installation_id, full_name: full_name.into(), permission: permission.into() }
    }

    #[test]
    fn github_sync_upserts_by_repo_id_and_replaces_memberships() {
        let store = Store::open_in_memory().unwrap();
        let out = store
            .sync_github_memberships("github:1", &[grant(10, 1, "o/a", "admin"), grant(11, 1, "o/b", "pull")], true)
            .unwrap();
        assert_eq!(out, SyncOutcome::default());
        let a = store.get_workspace("gh_10").unwrap().unwrap();
        assert_eq!(
            (a.name.as_str(), a.github_full_name.as_deref(), a.github_installation_id, a.owner_id.as_deref()),
            ("o/a", Some("o/a"), Some(1), None)
        );
        assert!(store.find_workspace_by_invite_code_hash(&crate::auth::hash_secret("github:10")).unwrap().is_none());
        store.sync_github_memberships("github:2", &[grant(11, 1, "o/b", "push")], true).unwrap();

        // A rename keeps the workspace id; a moved installation is picked up.
        store.sync_github_memberships("github:1", &[grant(10, 5, "o/renamed", "admin"), grant(11, 1, "o/b", "pull")], true).unwrap();
        let a = store.get_workspace("gh_10").unwrap().unwrap();
        assert_eq!((a.name.as_str(), a.github_full_name.as_deref(), a.github_installation_id), ("o/renamed", Some("o/renamed"), Some(5)));
        let mine = store.list_github_workspaces_for_user("github:1").unwrap();
        assert_eq!(mine.iter().map(|(w, p, _)| (w.workspace_id.as_str(), p.as_str())).collect::<Vec<_>>(), [("gh_11", "pull"), ("gh_10", "admin")]);

        // Dropping a repo removes the membership and revokes only that user's live peers there.
        store.issue_peer("inst_1a", "github:1", "A", "h1a", "gh_11").unwrap();
        store.issue_peer("inst_1b", "github:1", "A2", "h1b", "gh_10").unwrap();
        store.issue_peer("inst_2", "github:2", "B", "h2", "gh_11").unwrap();
        let out = store.sync_github_memberships("github:1", &[grant(10, 5, "o/renamed", "admin")], true).unwrap();
        assert_eq!(out.removed_workspaces, ["gh_11"]);
        assert_eq!(out.revoked_instances, ["inst_1a"]);
        assert!(store.get_member("gh_11", "github:1").unwrap().is_none());
        assert!(store.get_member("gh_11", "github:2").unwrap().is_some());
        assert!(store.find_peer_by_secret_hash("h1a").unwrap().is_none());
        assert!(store.find_peer_by_secret_hash("h1b").unwrap().is_some());
        assert!(store.find_peer_by_secret_hash("h2").unwrap().is_some());

        // A partial listing never removes anything.
        let out = store.sync_github_memberships("github:1", &[], false).unwrap();
        assert_eq!(out, SyncOutcome::default());
        assert!(store.get_member("gh_10", "github:1").unwrap().is_some());
        // An empty complete listing removes everything.
        let out = store.sync_github_memberships("github:1", &[], true).unwrap();
        assert_eq!(out.removed_workspaces, ["gh_10"]);
        assert_eq!(out.revoked_instances, ["inst_1b"]);
        assert!(store.list_github_workspaces_for_user("github:1").unwrap().is_empty());
    }

    #[test]
    fn github_revocation_and_stale_listing() {
        let store = Store::open_in_memory().unwrap();
        store.sync_github_memberships("github:1", &[grant(10, 1, "o/a", "admin")], true).unwrap();
        store.sync_github_memberships("github:2", &[grant(10, 1, "o/a", "pull")], true).unwrap();
        store.sync_github_memberships("github:3", &[grant(10, 1, "o/a", "pull")], true).unwrap();
        store.issue_peer("p1", "github:1", "A", "h1", "gh_10").unwrap();
        store.issue_peer("p2", "github:2", "B", "h2", "gh_10").unwrap();
        // github:3 has no live peer.
        store.lock().execute("UPDATE workspace_members SET checked_at = 100", []).unwrap();
        let stale = store.list_stale_members(200, 0, 10).unwrap();
        assert_eq!(stale, [("gh_10".to_string(), "github:1".to_string()), ("gh_10".to_string(), "github:2".to_string())]);
        assert_eq!(store.list_stale_members(200, 0, 1).unwrap().len(), 1, "bounded");
        assert!(store.list_stale_members(50, 0, 10).unwrap().is_empty());

        // Backoff: a member attempted after the cutoff is skipped; a later cutoff brings it back.
        store.record_attempt("gh_10", "github:2", 150).unwrap();
        assert_eq!(store.list_stale_members(200, 100, 10).unwrap(), [("gh_10".to_string(), "github:1".to_string())]);
        assert_eq!(store.list_stale_members(200, 151, 10).unwrap().len(), 2);

        store.touch_member("gh_10", "github:1", "push", 500).unwrap();
        let m = store.get_member("gh_10", "github:1").unwrap().unwrap();
        assert_eq!((m.permission.as_str(), m.checked_at), ("push", 500));

        assert_eq!(store.live_peer_ids("gh_10", "github:2").unwrap(), ["p2"]);
        assert_eq!(store.revoke_member("gh_10", "github:2").unwrap(), ["p2"]);
        assert!(store.get_member("gh_10", "github:2").unwrap().is_none());
        assert!(store.find_peer_by_secret_hash("h1").unwrap().is_some());
        assert_eq!(store.revoke_workspace_access("gh_10").unwrap(), ["p1"]);
        assert!(store.get_member("gh_10", "github:1").unwrap().is_none());
        assert!(store.get_member("gh_10", "github:3").unwrap().is_none());
        assert!(store.find_peer_by_secret_hash("h1").unwrap().is_none());
    }

    #[test]
    fn projects_and_audit() {
        let store = Store::open_in_memory().unwrap();
        store.upsert_project("p1", "c1").unwrap();
        store.upsert_project("p1", "c2").unwrap();
        store.save_webhook("p1", "w", "t").unwrap();
        let p = store.get_project("p1").unwrap().unwrap();
        assert_eq!((p.forum_channel_id.as_str(), p.webhook_id.as_deref()), ("c2", Some("w")));
        assert_eq!(store.list_projects().unwrap(), vec![("p1".to_string(), "c2".to_string())]);
        store.audit("actor", "did:thing", Some("detail"));
        store.audit("actor", "did:other", None);
        let rows = store.list_audit(10).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].action, "did:other");
        assert_eq!(rows[1].detail.as_deref(), Some("detail"));
    }

    #[test]
    fn audit_for_workspace_matches_peer_and_workspace_events_only() {
        let store = Store::open_in_memory().unwrap();
        store.create_workspace("ws_1", "One", "inv1", Some("user-1")).unwrap();
        store.create_workspace("ws_2", "Two", "inv2", Some("user-2")).unwrap();
        store.issue_peer("inst_a", "user-1", "Ann", "ha", "ws_1").unwrap();
        store.issue_peer("inst_b", "user-2", "Bob", "hb", "ws_2").unwrap();
        store.audit("relay", "workspace:created", Some("ws_1"));
        store.audit("user-1", "peer:minted", Some("inst_a in ws_1"));
        store.audit("inst_a", "claim:acquired", Some("src/main.rs"));
        store.audit("user-2", "peer:minted", Some("inst_b in ws_2"));
        store.audit("inst_b", "claim:acquired", Some("src/lib.rs"));
        store.audit("relay", "relay:rate-limited", Some("203.0.113.1"));

        let rows = store.list_audit_for_workspace("ws_1", 100).unwrap();
        let actions: Vec<&str> = rows.iter().map(|r| r.action.as_str()).collect();
        assert_eq!(actions, ["claim:acquired", "peer:minted", "workspace:created"], "{rows:?}");
        assert_eq!(store.list_audit_for_workspace("ws_2", 100).unwrap().len(), 2);
        assert!(store.list_audit_for_workspace("ws_missing", 100).unwrap().is_empty());
    }

    #[test]
    fn ensure_column_is_idempotent() {
        let store = Store::open_in_memory().unwrap();
        let db = store.lock();
        ensure_column(&db, "peers", "extra", "extra TEXT").unwrap();
        ensure_column(&db, "peers", "extra", "extra TEXT").unwrap();
        assert!(columns(&db, "peers").contains(&"extra".to_string()));
    }
}
