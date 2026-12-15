import { randomBytes } from 'node:crypto';
import type { PendingInvite } from '@t3-board/shared';
import { audit, type Store } from '../db/store.js';

export interface CreatedInvite {
  inviteId: string;
  toSessionId: string;
  toInstanceId: string;
  toName: string;
  threadId: string;
  threadTitle: string;
  note: string | null;
  createdAt: number;
}

interface ThreadRefRow {
  thread_id: string;
  title: string;
  project_id: string;
}

interface CandidateSessionRow {
  session_id: string;
  instance_id: string;
  display_name: string;
}

interface PendingInviteRow {
  invite_id: string;
  thread_id: string;
  thread_title: string;
  from_session: string;
  from_instance_id: string;
  from_name: string;
  from_branch: string | null;
  from_head_commit: string | null;
  note: string | null;
  created_at: number;
}

interface InviteRow {
  invite_id: string;
  thread_id: string;
  status: string;
  title: string;
}

export function createInvites(
  store: Store,
  from: { sessionId: string; instanceId: string; projectId: string; workspaceId?: string },
  params: { threadId?: string; note?: string; to?: string },
): CreatedInvite[] {
  const workspaceId = from.workspaceId ?? 'default';
  let thread: ThreadRefRow | undefined;

  if (params.threadId) {
    thread = store
      .prepare('SELECT thread_id, title, project_id FROM threads WHERE thread_id = ? AND workspace_id = ?')
      .get(params.threadId, workspaceId) as ThreadRefRow | undefined;
    if (!thread) throw new Error(`unknown thread ${params.threadId}`);
  } else {
    thread = store
      .prepare(`
        SELECT t.thread_id AS thread_id, t.title AS title, t.project_id AS project_id
        FROM thread_members tm
        JOIN threads t ON t.thread_id = tm.thread_id
        WHERE tm.session_id = ? AND tm.left_at IS NULL AND t.workspace_id = ?
        ORDER BY tm.joined_at DESC, t.last_activity DESC
        LIMIT 1
      `)
      .get(from.sessionId, workspaceId) as ThreadRefRow | undefined;
    if (!thread) throw new Error('sender has no active joined thread');
  }

  const candidates = store
    .prepare(`
      SELECT s.session_id AS session_id, s.instance_id AS instance_id, p.display_name AS display_name
      FROM sessions s
      JOIN peers p ON p.instance_id = s.instance_id
      WHERE s.project_id = ? AND s.state = 'active' AND s.session_id != ? AND s.workspace_id = ?
    `)
    .all(thread.project_id, from.sessionId, workspaceId) as CandidateSessionRow[];

  const note = params.note ?? null;
  const created: CreatedInvite[] = [];

  for (const target of candidates) {
    if (params.to && params.to !== 'all' && target.instance_id !== params.to && target.session_id !== params.to) {
      continue;
    }

    const membership = store
      .prepare(`
        SELECT 1 AS present FROM thread_members
        WHERE thread_id = ? AND session_id = ? AND left_at IS NULL
      `)
      .get(thread.thread_id, target.session_id) as { present: number } | undefined;
    if (membership) continue;

    const existing = store
      .prepare(`
        SELECT 1 AS present FROM invites
        WHERE to_session = ? AND thread_id = ? AND status = 'pending'
      `)
      .get(target.session_id, thread.thread_id) as { present: number } | undefined;
    if (existing) continue;

    const inviteId = `inv_${randomBytes(6).toString('hex')}`;
    const createdAt = Date.now();
    store
      .prepare(`
        INSERT INTO invites (invite_id, from_session, to_session, thread_id, note, status, created_at)
        VALUES (?, ?, ?, ?, ?, 'pending', ?)
      `)
      .run(inviteId, from.sessionId, target.session_id, thread.thread_id, note, createdAt);
    audit(store, from.instanceId, 'invite:created', `invite ${inviteId} to ${target.session_id} thread ${thread.thread_id}`);

    created.push({
      inviteId,
      toSessionId: target.session_id,
      toInstanceId: target.instance_id,
      toName: target.display_name,
      threadId: thread.thread_id,
      threadTitle: thread.title,
      note,
      createdAt,
    });
  }

  return created;
}

export function getPendingInvites(store: Store, sessionId: string): PendingInvite[] {
  const rows = store
    .prepare(`
      SELECT
        i.invite_id AS invite_id,
        i.thread_id AS thread_id,
        t.title AS thread_title,
        i.from_session AS from_session,
        s.instance_id AS from_instance_id,
        p.display_name AS from_name,
        s.branch AS from_branch,
        s.head_commit AS from_head_commit,
        i.note AS note,
        i.created_at AS created_at
      FROM invites i
      JOIN threads t ON t.thread_id = i.thread_id
      JOIN sessions s ON s.session_id = i.from_session
      JOIN peers p ON p.instance_id = s.instance_id
      WHERE i.to_session = ? AND i.status = 'pending'
      ORDER BY i.created_at ASC
    `)
    .all(sessionId) as PendingInviteRow[];

  return rows.map((row) => ({
    inviteId: row.invite_id,
    threadId: row.thread_id,
    threadTitle: row.thread_title,
    fromSessionId: row.from_session,
    fromInstanceId: row.from_instance_id,
    fromName: row.from_name,
    fromBranch: row.from_branch,
    fromHeadCommit: row.from_head_commit,
    note: row.note,
    createdAt: row.created_at,
  }));
}

export function acceptInvite(
  store: Store,
  sessionId: string,
  instanceId: string,
  inviteId: string,
): { ok: true; threadId: string; title: string } {
  const run = store.transaction((): { ok: true; threadId: string; title: string } => {
    const row = store
      .prepare(`
        SELECT i.invite_id AS invite_id, i.thread_id AS thread_id, i.status AS status, t.title AS title
        FROM invites i
        JOIN threads t ON t.thread_id = i.thread_id
        WHERE i.invite_id = ? AND i.to_session = ?
      `)
      .get(inviteId, sessionId) as InviteRow | undefined;
    if (!row) throw new Error(`unknown invite ${inviteId}`);
    if (row.status !== 'pending') throw new Error(`invite ${inviteId} is not pending`);

    const now = Date.now();
    store
      .prepare("UPDATE invites SET status = 'accepted' WHERE invite_id = ?")
      .run(inviteId);
    store
      .prepare(`
        INSERT INTO thread_members (thread_id, session_id, joined_at, left_at)
        VALUES (?, ?, ?, NULL)
        ON CONFLICT(thread_id, session_id) DO UPDATE SET left_at = NULL, joined_at = excluded.joined_at
      `)
      .run(row.thread_id, sessionId, now);
    audit(store, instanceId, 'invite:accepted', `invite ${inviteId} thread ${row.thread_id}`);
    return { ok: true, threadId: row.thread_id, title: row.title };
  });
  return run();
}

export function declineInvite(
  store: Store,
  sessionId: string,
  instanceId: string,
  inviteId: string,
): { ok: true } {
  const row = store
    .prepare(`
      SELECT invite_id, thread_id, status FROM invites
      WHERE invite_id = ? AND to_session = ?
    `)
    .get(inviteId, sessionId) as { invite_id: string; thread_id: string; status: string } | undefined;
  if (!row) throw new Error(`unknown invite ${inviteId}`);
  if (row.status !== 'pending') throw new Error(`invite ${inviteId} is not pending`);

  store
    .prepare("UPDATE invites SET status = 'declined' WHERE invite_id = ?")
    .run(inviteId);
  audit(store, instanceId, 'invite:declined', `invite ${inviteId} thread ${row.thread_id}`);
  return { ok: true };
}
