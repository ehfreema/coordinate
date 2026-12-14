import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type Store = Database.Database;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS peers (
  instance_id       TEXT PRIMARY KEY,
  owner_discord_id  TEXT NOT NULL,
  display_name      TEXT NOT NULL,
  secret_hash       TEXT NOT NULL,
  created_at        INTEGER NOT NULL,
  revoked_at        INTEGER
);
CREATE INDEX IF NOT EXISTS idx_peers_secret ON peers(secret_hash);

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
  created_at        INTEGER NOT NULL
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
  last_activity  INTEGER NOT NULL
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
  discord_message_id  TEXT PRIMARY KEY,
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
  resource    TEXT NOT NULL,
  project_id  TEXT NOT NULL,
  session_id  TEXT NOT NULL,
  expires_at  INTEGER NOT NULL,
  PRIMARY KEY (resource, project_id)
);
CREATE INDEX IF NOT EXISTS idx_claims_expires ON claims(expires_at);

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
  return db;
}

function ensureColumn(store: Store, table: string, column: string, ddl: string): void {
  const columns = store.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!columns.some((c) => c.name === column)) {
    store.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  }
}

export function audit(store: Store, actor: string, action: string, detail?: string): void {
  store
    .prepare('INSERT INTO audit (ts, actor, action, detail) VALUES (?, ?, ?, ?)')
    .run(Date.now(), actor, action, detail ?? null);
}

export function upsertProject(store: Store, projectId: string, forumChannelId: string): void {
  store
    .prepare(`
      INSERT INTO projects (project_id, forum_channel_id, created_at)
      VALUES (?, ?, ?)
      ON CONFLICT(project_id) DO UPDATE SET forum_channel_id = excluded.forum_channel_id
    `)
    .run(projectId, forumChannelId, Date.now());
}

export function getProject(store: Store, projectId: string):
  | { project_id: string; forum_channel_id: string; webhook_id: string | null; webhook_token: string | null }
  | undefined {
  return store
    .prepare('SELECT project_id, forum_channel_id, webhook_id, webhook_token FROM projects WHERE project_id = ?')
    .get(projectId) as
    | { project_id: string; forum_channel_id: string; webhook_id: string | null; webhook_token: string | null }
    | undefined;
}

export function saveWebhook(store: Store, projectId: string, webhookId: string, webhookToken: string): void {
  store
    .prepare('UPDATE projects SET webhook_id = ?, webhook_token = ? WHERE project_id = ?')
    .run(webhookId, webhookToken, projectId);
}

export function listProjects(store: Store): { project_id: string; forum_channel_id: string }[] {
  return store
    .prepare('SELECT project_id, forum_channel_id FROM projects ORDER BY project_id')
    .all() as { project_id: string; forum_channel_id: string }[];
}

export interface PeerRow {
  instance_id: string;
  owner_discord_id: string;
  display_name: string;
  secret_hash: string;
  created_at: number;
  revoked_at: number | null;
}

export function issuePeer(
  store: Store,
  instanceId: string,
  ownerDiscordId: string,
  displayName: string,
  secretHash: string,
): void {
  store
    .prepare(`
      INSERT INTO peers (instance_id, owner_discord_id, display_name, secret_hash, created_at)
      VALUES (?, ?, ?, ?, ?)
    `)
    .run(instanceId, ownerDiscordId, displayName, secretHash, Date.now());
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
