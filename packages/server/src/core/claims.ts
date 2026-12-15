import type { ClaimQueueEntry, ClaimResult, PendingClaimGrant, WaitingOnClaim } from '@t3-board/shared';
import { audit, type Store } from '../db/store.js';

export type { ClaimResult };

/** A claim handed to the front of the wait queue inside a transaction. */
export interface ClaimGrant {
  sessionId: string;
  instanceId: string;
  resource: string;
  projectId: string;
  workspaceId: string;
  expiresAt: number;
  threadId: string | null;
}

export interface AcquireClaimOutcome {
  result: ClaimResult;
  /** Grants made while advancing expired claims (notify these sessions). */
  grants: ClaimGrant[];
}

export interface ReleaseClaimOutcome {
  ok: true;
  released: boolean;
  /** True when the caller was waiting and release cancelled its queue entry. */
  cancelled: boolean;
  /** The waiter granted the claim by this release, if any. */
  granted: ClaimGrant | null;
  grants: ClaimGrant[];
}

interface ExistingClaimRow {
  resource: string;
  project_id: string;
  session_id: string;
  expires_at: number;
  instance_id: string | null;
  display_name: string | null;
}

interface QueueRow {
  id: number;
  session_id: string;
  instance_id: string;
  ttl_minutes: number;
  thread_id: string | null;
  priority: number;
  expires_at: number;
  display_name: string | null;
}

const QUEUE_ORDER = 'ORDER BY q.priority DESC, q.id ASC';

function clampTtl(ttlMinutes: number | undefined): number {
  const rawTtl = ttlMinutes ?? 30;
  return Number.isFinite(rawTtl) ? Math.min(240, Math.max(1, Math.floor(rawTtl))) : 30;
}

function queueRows(
  store: Store,
  workspaceId: string,
  resource: string,
  projectId: string,
): QueueRow[] {
  return store
    .prepare(`
      SELECT q.id AS id, q.session_id AS session_id, q.instance_id AS instance_id,
             q.ttl_minutes AS ttl_minutes, q.thread_id AS thread_id,
             q.priority AS priority, q.expires_at AS expires_at,
             p.display_name AS display_name
      FROM claim_queue q
      LEFT JOIN peers p ON p.instance_id = q.instance_id
      WHERE q.workspace_id = ? AND q.resource = ? AND q.project_id = ?
      ${QUEUE_ORDER}
    `)
    .all(workspaceId, resource, projectId) as QueueRow[];
}

function toQueueEntry(row: QueueRow): ClaimQueueEntry {
  return {
    sessionId: row.session_id,
    instanceId: row.instance_id,
    by: row.display_name ?? row.instance_id,
    isOwner: row.priority > 0,
  };
}

/**
 * The workspace owner is the peer whose `owner_discord_id` matches
 * `workspaces.owner_discord_id` (the same modeling the Rust server uses).
 * Workspaces without an owner recorded give nobody priority.
 */
export function isWorkspaceOwner(store: Store, workspaceId: string, instanceId: string): boolean {
  try {
    const row = store
      .prepare(`
        SELECT 1 AS present
        FROM workspaces w
        JOIN peers p ON p.instance_id = ? AND p.workspace_id = w.workspace_id
        WHERE w.workspace_id = ? AND w.owner_discord_id IS NOT NULL AND p.owner_discord_id = w.owner_discord_id
      `)
      .get(instanceId, workspaceId) as { present: number } | undefined;
    return row !== undefined;
  } catch {
    return false;
  }
}

function pruneExpiredQueueEntries(store: Store, now: number): number {
  return store.prepare('DELETE FROM claim_queue WHERE expires_at <= ?').run(now).changes;
}

/**
 * Grant the freed resource to the front of its queue (owner-priority first,
 * then FIFO). Caller must hold a transaction and guarantee no live claim row
 * exists for the key. Returns the grant, or null when nobody is waiting.
 */
function grantFront(
  store: Store,
  workspaceId: string,
  resource: string,
  projectId: string,
  now: number,
): ClaimGrant | null {
  const rows = queueRows(store, workspaceId, resource, projectId).filter((r) => r.expires_at > now);
  const front = rows[0];
  if (!front) return null;
  store.prepare('DELETE FROM claim_queue WHERE id = ?').run(front.id);
  const ttlMinutes = clampTtl(front.ttl_minutes);
  const expiresAt = now + ttlMinutes * 60 * 1000;
  store
    .prepare(`
      INSERT INTO claims (workspace_id, resource, project_id, session_id, expires_at, granted_at, thread_id)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, resource, project_id) DO UPDATE SET
        session_id = excluded.session_id,
        expires_at = excluded.expires_at,
        granted_at = excluded.granted_at,
        thread_id = excluded.thread_id
    `)
    .run(workspaceId, resource, projectId, front.session_id, expiresAt, now, front.thread_id);
  audit(store, front.instance_id, 'claim:granted', resource);
  return {
    sessionId: front.session_id,
    instanceId: front.instance_id,
    resource,
    projectId,
    workspaceId,
    expiresAt,
    threadId: front.thread_id,
  };
}

/**
 * Advance every claim whose holder expired: delete the expired claim and
 * grant the resource to the front waiter, in the caller's transaction.
 * Expired queue entries are pruned first. Returns all grants made.
 */
export function advanceClaimQueues(store: Store, now = Date.now()): ClaimGrant[] {
  pruneExpiredQueueEntries(store, now);
  const expired = store
    .prepare('SELECT workspace_id, resource, project_id FROM claims WHERE expires_at <= ?')
    .all(now) as { workspace_id: string; resource: string; project_id: string }[];
  if (expired.length === 0) return [];
  store.prepare('DELETE FROM claims WHERE expires_at <= ?').run(now);
  const grants: ClaimGrant[] = [];
  for (const key of expired) {
    const grant = grantFront(store, key.workspace_id, key.resource, key.project_id, now);
    if (grant) grants.push(grant);
  }
  return grants;
}

/** @deprecated Pruning alone would strand waiters; prefer advanceClaimQueues. Kept for compatibility. */
export function pruneExpiredClaims(store: Store, now = Date.now()): number {
  const result = store.prepare('DELETE FROM claims WHERE expires_at <= ?').run(now);
  pruneExpiredQueueEntries(store, now);
  return result.changes;
}

function enqueue(
  store: Store,
  params: {
    workspaceId: string;
    projectId: string;
    sessionId: string;
    instanceId: string;
    resource: string;
    ttlMinutes: number;
    threadId?: string | null;
    now: number;
  },
): void {
  const existing = store
    .prepare(`
      SELECT 1 AS present FROM claim_queue
      WHERE workspace_id = ? AND resource = ? AND project_id = ? AND session_id = ?
    `)
    .get(params.workspaceId, params.resource, params.projectId, params.sessionId) as
    | { present: number }
    | undefined;
  if (existing) return; // idempotent: re-claiming while queued keeps its place
  const priority = isWorkspaceOwner(store, params.workspaceId, params.instanceId) ? 1 : 0;
  store
    .prepare(`
      INSERT INTO claim_queue
        (workspace_id, resource, project_id, session_id, instance_id, ttl_minutes, thread_id, priority, enqueued_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    .run(
      params.workspaceId,
      params.resource,
      params.projectId,
      params.sessionId,
      params.instanceId,
      params.ttlMinutes,
      params.threadId ?? null,
      priority,
      params.now,
      params.now + params.ttlMinutes * 60 * 1000,
    );
  audit(store, params.instanceId, 'claim:queued', params.resource);
}

function queuedResult(
  store: Store,
  params: {
    workspaceId: string;
    projectId: string;
    resource: string;
    sessionId: string;
    holder: { by: string; instanceId: string; sessionId: string; expiresAt: number };
  },
): Extract<ClaimResult, { status: 'queued' }> {
  const rows = queueRows(store, params.workspaceId, params.resource, params.projectId);
  const index = rows.findIndex((r) => r.session_id === params.sessionId);
  const mine = index >= 0 ? rows[index] : undefined;
  return {
    status: 'queued',
    resource: params.resource,
    projectId: params.projectId,
    position: index >= 0 ? index + 1 : rows.length + 1,
    aheadOfYou: index >= 0 ? rows.slice(0, index).map(toQueueEntry) : rows.map(toQueueEntry),
    by: params.holder.by,
    instanceId: params.holder.instanceId,
    sessionId: params.holder.sessionId,
    expiresAt: params.holder.expiresAt,
    queuedExpiresAt: mine?.expires_at,
  };
}

export function acquireClaim(
  store: Store,
  params: {
    projectId: string;
    sessionId: string;
    instanceId: string;
    resource: string;
    ttlMinutes?: number;
    workspaceId?: string;
    threadId?: string | null;
    cancel?: boolean;
  },
): AcquireClaimOutcome {
  const workspaceId = params.workspaceId ?? 'default';
  const resource = params.resource.trim();
  if (!resource) throw new Error('resource is required');

  const ttlMinutes = clampTtl(params.ttlMinutes);
  const now = Date.now();
  const expiresAt = now + ttlMinutes * 60 * 1000;

  const run = store.transaction((): AcquireClaimOutcome => {
    const grants = advanceClaimQueues(store, now);

    if (params.cancel) {
      const deleted = store
        .prepare(`
          DELETE FROM claim_queue
          WHERE workspace_id = ? AND resource = ? AND project_id = ? AND session_id = ?
        `)
        .run(workspaceId, resource, params.projectId, params.sessionId);
      if (deleted.changes > 0) audit(store, params.instanceId, 'claim:queue-cancelled', resource);
      return {
        result: { status: 'cancelled', resource, projectId: params.projectId, cancelled: deleted.changes > 0 },
        grants,
      };
    }

    const existing = store
      .prepare(`
        SELECT
          c.resource AS resource,
          c.project_id AS project_id,
          c.session_id AS session_id,
          c.expires_at AS expires_at,
          s.instance_id AS instance_id,
          p.display_name AS display_name
        FROM claims c
        LEFT JOIN sessions s ON s.session_id = c.session_id
        LEFT JOIN peers p ON p.instance_id = s.instance_id
        WHERE c.workspace_id = ? AND c.resource = ? AND c.project_id = ?
      `)
      .get(workspaceId, resource, params.projectId) as ExistingClaimRow | undefined;

    if (existing && existing.session_id !== params.sessionId) {
      enqueue(store, {
        workspaceId,
        projectId: params.projectId,
        sessionId: params.sessionId,
        instanceId: params.instanceId,
        resource,
        ttlMinutes,
        threadId: params.threadId,
        now,
      });
      return {
        result: queuedResult(store, {
          workspaceId,
          projectId: params.projectId,
          resource,
          sessionId: params.sessionId,
          holder: {
            by: existing.display_name ?? existing.instance_id ?? existing.session_id,
            instanceId: existing.instance_id ?? '',
            sessionId: existing.session_id,
            expiresAt: existing.expires_at,
          },
        }),
        grants,
      };
    }

    if (!existing) {
      // No live holder (e.g. the claim row vanished): the queue front wins
      // before a brand-new caller may jump in.
      const grant = grantFront(store, workspaceId, resource, params.projectId, now);
      if (grant) {
        grants.push(grant);
        if (grant.sessionId !== params.sessionId) {
          enqueue(store, {
            workspaceId,
            projectId: params.projectId,
            sessionId: params.sessionId,
            instanceId: params.instanceId,
            resource,
            ttlMinutes,
            threadId: params.threadId,
            now,
          });
          return {
            result: queuedResult(store, {
              workspaceId,
              projectId: params.projectId,
              resource,
              sessionId: params.sessionId,
              holder: {
                by: grant.instanceId,
                instanceId: grant.instanceId,
                sessionId: grant.sessionId,
                expiresAt: grant.expiresAt,
              },
            }),
            grants,
          };
        }
        return {
          result: { status: 'claimed', resource, projectId: params.projectId, expiresAt: grant.expiresAt },
          grants,
        };
      }
    }

    store
      .prepare(`
        INSERT INTO claims (workspace_id, resource, project_id, session_id, expires_at, granted_at, thread_id)
        VALUES (?, ?, ?, ?, ?, NULL, ?)
        ON CONFLICT(workspace_id, resource, project_id) DO UPDATE SET
          session_id = excluded.session_id,
          expires_at = excluded.expires_at,
          granted_at = NULL,
          thread_id = COALESCE(excluded.thread_id, claims.thread_id)
      `)
      .run(workspaceId, resource, params.projectId, params.sessionId, expiresAt, params.threadId ?? null);
    store
      .prepare(`
        DELETE FROM claim_queue
        WHERE workspace_id = ? AND resource = ? AND project_id = ? AND session_id = ?
      `)
      .run(workspaceId, resource, params.projectId, params.sessionId);
    audit(store, params.instanceId, 'claim:acquired', resource);
    return { result: { status: 'claimed', resource, projectId: params.projectId, expiresAt }, grants };
  });
  return run();
}

export function releaseClaim(
  store: Store,
  params: { projectId: string; sessionId: string; instanceId: string; resource: string; workspaceId?: string },
): ReleaseClaimOutcome {
  const workspaceId = params.workspaceId ?? 'default';
  const resource = params.resource.trim();
  const now = Date.now();
  const run = store.transaction((): ReleaseClaimOutcome => {
    const grants = advanceClaimQueues(store, now);
    const result = store
      .prepare('DELETE FROM claims WHERE workspace_id = ? AND resource = ? AND project_id = ? AND session_id = ?')
      .run(workspaceId, resource, params.projectId, params.sessionId);
    const released = result.changes > 0;
    let granted: ClaimGrant | null = null;
    let cancelled = false;
    if (released) {
      audit(store, params.instanceId, 'claim:released', resource);
      granted = grantFront(store, workspaceId, resource, params.projectId, now);
      if (granted) grants.push(granted);
    } else {
      // Not the holder: releasing cancels the caller's queue entry, if any.
      const deleted = store
        .prepare(`
          DELETE FROM claim_queue
          WHERE workspace_id = ? AND resource = ? AND project_id = ? AND session_id = ?
        `)
        .run(workspaceId, resource, params.projectId, params.sessionId);
      cancelled = deleted.changes > 0;
      if (cancelled) audit(store, params.instanceId, 'claim:queue-cancelled', resource);
    }
    return { ok: true, released, cancelled, granted, grants };
  });
  return run();
}

export function listSessionClaims(
  store: Store,
  sessionId: string,
  now = Date.now(),
): Array<{ resource: string; projectId: string; expiresAt: number }> {
  const run = store.transaction(() => {
    advanceClaimQueues(store, now);
    const rows = store
      .prepare(`
        SELECT resource, project_id, expires_at FROM claims
        WHERE session_id = ?
        ORDER BY expires_at ASC
      `)
      .all(sessionId) as { resource: string; project_id: string; expires_at: number }[];
    return rows.map((row) => ({
      resource: row.resource,
      projectId: row.project_id,
      expiresAt: row.expires_at,
    }));
  });
  return run();
}

/** Claims granted to this session from the queue and not yet acknowledged by re-claiming. */
export function listPendingClaimGrants(store: Store, sessionId: string, now = Date.now()): PendingClaimGrant[] {
  const rows = store
    .prepare(`
      SELECT resource, project_id, expires_at, granted_at, thread_id FROM claims
      WHERE session_id = ? AND granted_at IS NOT NULL AND expires_at > ?
      ORDER BY granted_at ASC
    `)
    .all(sessionId, now) as {
    resource: string;
    project_id: string;
    expires_at: number;
    granted_at: number;
    thread_id: string | null;
  }[];
  return rows.map((row) => ({
    resource: row.resource,
    projectId: row.project_id,
    expiresAt: row.expires_at,
    grantedAt: row.granted_at,
    threadId: row.thread_id,
  }));
}

/** This session's queue entries (still waiting), with positions. */
export function listSessionWaiting(
  store: Store,
  sessionId: string,
  workspaceId = 'default',
  now = Date.now(),
): WaitingOnClaim[] {
  const rows = store
    .prepare(`
      SELECT workspace_id, resource, project_id, expires_at FROM claim_queue
      WHERE session_id = ? AND workspace_id = ? AND expires_at > ?
      ORDER BY enqueued_at ASC, id ASC
    `)
    .all(sessionId, workspaceId, now) as {
    workspace_id: string;
    resource: string;
    project_id: string;
    expires_at: number;
  }[];
  return rows.map((row) => {
    const queue = queueRows(store, row.workspace_id, row.resource, row.project_id).filter(
      (r) => r.expires_at > now,
    );
    const index = queue.findIndex((r) => r.session_id === sessionId);
    const holder = store
      .prepare('SELECT session_id FROM claims WHERE workspace_id = ? AND resource = ? AND project_id = ?')
      .get(row.workspace_id, row.resource, row.project_id) as { session_id: string } | undefined;
    return {
      resource: row.resource,
      projectId: row.project_id,
      position: index >= 0 ? index + 1 : queue.length + 1,
      aheadOfYou: index >= 0 ? queue.slice(0, index).map(toQueueEntry) : queue.map(toQueueEntry),
      expiresAt: row.expires_at,
      holderSessionId: holder?.session_id,
    };
  });
}
