import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type Store = Database.Database;

const SCHEMA = `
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
  workspace_id   TEXT NOT NULL DEFAULT 'default'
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
  message_id          TEXT PRIMARY KEY,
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
`;

export function openStore(path: string): Store {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA);
  ensureColumn(db, 'messages', 'author_name', "author_name TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'messages', 'body', "body TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'messages', 'attachments', "attachments TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, 'messages', 'envelope_version', 'envelope_version INTEGER NOT NULL DEFAULT 1');
  ensureColumn(db, 'sessions', 'roles', "roles TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, 'sessions', 'stop_reason', 'stop_reason TEXT');
  ensureColumn(db, 'sessions', 'last_activity_at', 'last_activity_at INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'claims', 'granted_at', 'granted_at INTEGER');
  ensureColumn(db, 'claims', 'thread_id', 'thread_id TEXT');
  ensureColumn(db, 'peers', 'owner_id', 'owner_id TEXT');
  ensureColumn(db, 'workspaces', 'owner_id', 'owner_id TEXT');
  ensureColumn(db, 'messages', 'message_id', 'message_id TEXT');
  backfillRenamedColumns(db);
  for (const table of ['peers', 'sessions', 'threads', 'claims']) {
    ensureColumn(db, table, 'workspace_id', "workspace_id TEXT NOT NULL DEFAULT 'default'");
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_peers_workspace ON peers(workspace_id);
    CREATE INDEX IF NOT EXISTS idx_threads_workspace ON threads(workspace_id, project_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_workspace ON sessions(workspace_id, project_id);
  `);
  migrateClaimsPrimaryKey(db);
  return db;
}

/**
 * Legacy DBs have PRIMARY KEY (resource, project_id) on claims, which would
 * collide across workspaces. Rebuild the table with the workspace-scoped key.
 * Existing rows keep workspace_id = 'default', so single-tenant data is intact.
 */
function migrateClaimsPrimaryKey(store: Store): void {
  const columns = store.prepare('PRAGMA table_info(claims)').all() as { name: string; pk: number }[];
  const pkCols = columns.filter((c) => c.pk > 0).map((c) => c.name);
  if (pkCols.includes('workspace_id')) return;
  store.transaction(() => {
    store.exec(`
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
    `);
  })();
}

function ensureColumn(store: Store, table: string, column: string, ddl: string): void {
  const columns = store.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!columns.some((c) => c.name === column)) {
    store.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  }
}

function hasColumn(store: Store, table: string, column: string): boolean {
  const columns = store.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return columns.some((c) => c.name === column);
}

/**
 * Legacy DBs still carry owner_discord_id / discord_message_id columns.
 * They stay in place unused; copy their values into the renamed columns.
 * (On legacy messages tables the old column remains the PRIMARY KEY, but
 * SQLite permits NULLs there, so new inserts write message_id only; the
 * unique index below enforces message_id integrity on those DBs.)
 */
function backfillRenamedColumns(db: Store): void {
  if (hasColumn(db, 'peers', 'owner_discord_id')) {
    db.exec(
      'UPDATE peers SET owner_id = owner_discord_id WHERE owner_id IS NULL AND owner_discord_id IS NOT NULL',
    );
  }
  if (hasColumn(db, 'workspaces', 'owner_discord_id')) {
    db.exec(
      'UPDATE workspaces SET owner_id = owner_discord_id WHERE owner_id IS NULL AND owner_discord_id IS NOT NULL',
    );
  }
  if (hasColumn(db, 'messages', 'discord_message_id')) {
    db.exec(
      'UPDATE messages SET message_id = discord_message_id WHERE message_id IS NULL AND discord_message_id IS NOT NULL',
    );
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_message_id ON messages(message_id)');
  }
}

export function audit(store: Store, actor: string, action: string, detail?: string): void {
  store
    .prepare('INSERT INTO audit (ts, actor, action, detail) VALUES (?, ?, ?, ?)')
    .run(Date.now(), actor, action, detail ?? null);
}

export interface PeerRow {
  instance_id: string;
  owner_id: string;
  display_name: string;
  secret_hash: string;
  created_at: number;
  revoked_at: number | null;
  workspace_id: string;
}

export function issuePeer(
  store: Store,
  instanceId: string,
  ownerId: string,
  displayName: string,
  secretHash: string,
  workspaceId = 'default',
): void {
  store
    .prepare(`
      INSERT INTO peers (instance_id, owner_id, display_name, secret_hash, created_at, workspace_id)
      VALUES (?, ?, ?, ?, ?, ?)
    `)
    .run(instanceId, ownerId, displayName, secretHash, Date.now(), workspaceId);
}

export interface WorkspaceRow {
  workspace_id: string;
  name: string;
  invite_code_hash: string;
  owner_id: string | null;
  created_at: number;
}

export function createWorkspace(
  store: Store,
  workspaceId: string,
  name: string,
  inviteCodeHash: string,
  ownerId?: string | null,
): WorkspaceRow {
  const createdAt = Date.now();
  const owner = ownerId ?? null;
  // Legacy DBs opened before this column existed get it via ensureColumn in
  // openStore, which runs before any createWorkspace call.
  store
    .prepare('INSERT INTO workspaces (workspace_id, name, invite_code_hash, owner_id, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(workspaceId, name, inviteCodeHash, owner, createdAt);
  return { workspace_id: workspaceId, name, invite_code_hash: inviteCodeHash, owner_id: owner, created_at: createdAt };
}

export function findWorkspaceByInviteCodeHash(store: Store, inviteCodeHash: string): WorkspaceRow | undefined {
  return store
    .prepare('SELECT * FROM workspaces WHERE invite_code_hash = ?')
    .get(inviteCodeHash) as WorkspaceRow | undefined;
}

export function getWorkspace(store: Store, workspaceId: string): WorkspaceRow | undefined {
  return store
    .prepare('SELECT * FROM workspaces WHERE workspace_id = ?')
    .get(workspaceId) as WorkspaceRow | undefined;
}

export function findPeerBySecretHash(store: Store, secretHash: string): PeerRow | undefined {
  return store
    .prepare('SELECT * FROM peers WHERE secret_hash = ? AND revoked_at IS NULL')
    .get(secretHash) as PeerRow | undefined;
}

export function revokePeer(store: Store, instanceId: string): boolean {
  const result = store
    .prepare('UPDATE peers SET revoked_at = ? WHERE instance_id = ? AND revoked_at IS NULL')
    .run(Date.now(), instanceId);
  return result.changes > 0;
}

export function listPeers(store: Store): PeerRow[] {
  return store.prepare('SELECT * FROM peers ORDER BY created_at').all() as PeerRow[];
}
