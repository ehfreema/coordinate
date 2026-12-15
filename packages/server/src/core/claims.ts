import { audit, type Store } from '../db/store.js';

export type ClaimResult =
  | { status: 'claimed'; resource: string; expiresAt: number }
  | {
      status: 'held';
      resource: string;
      by: string;
      instanceId: string;
      sessionId: string;
      expiresAt: number;
    };

interface ExistingClaimRow {
  resource: string;
  project_id: string;
  session_id: string;
  expires_at: number;
  instance_id: string | null;
  display_name: string | null;
}

export function pruneExpiredClaims(store: Store, now = Date.now()): number {
  const result = store.prepare('DELETE FROM claims WHERE expires_at <= ?').run(now);
  return result.changes;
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
  },
): ClaimResult {
  const workspaceId = params.workspaceId ?? 'default';
  const resource = params.resource.trim();
  if (!resource) throw new Error('resource is required');

  const rawTtl = params.ttlMinutes ?? 30;
  const ttlMinutes = Number.isFinite(rawTtl)
    ? Math.min(240, Math.max(1, Math.floor(rawTtl)))
    : 30;
  const now = Date.now();
  const expiresAt = now + ttlMinutes * 60 * 1000;

  const run = store.transaction((): ClaimResult => {
    pruneExpiredClaims(store, now);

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
      return {
        status: 'held',
        resource,
        by: existing.display_name ?? existing.instance_id ?? existing.session_id,
        instanceId: existing.instance_id ?? '',
        sessionId: existing.session_id,
        expiresAt: existing.expires_at,
      };
    }

    store
      .prepare(`
        INSERT INTO claims (workspace_id, resource, project_id, session_id, expires_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(workspace_id, resource, project_id) DO UPDATE SET
          session_id = excluded.session_id,
          expires_at = excluded.expires_at
      `)
      .run(workspaceId, resource, params.projectId, params.sessionId, expiresAt);
    audit(store, params.instanceId, 'claim:acquired', resource);
    return { status: 'claimed', resource, expiresAt };
  });
  return run();
}

export function releaseClaim(
  store: Store,
  params: { projectId: string; sessionId: string; instanceId: string; resource: string; workspaceId?: string },
): { ok: true; released: boolean } {
  const resource = params.resource.trim();
  const result = store
    .prepare('DELETE FROM claims WHERE workspace_id = ? AND resource = ? AND project_id = ? AND session_id = ?')
    .run(params.workspaceId ?? 'default', resource, params.projectId, params.sessionId);
  if (result.changes > 0) {
    audit(store, params.instanceId, 'claim:released', resource);
  }
  return { ok: true, released: result.changes > 0 };
}

export function listSessionClaims(
  store: Store,
  sessionId: string,
  now = Date.now(),
): Array<{ resource: string; projectId: string; expiresAt: number }> {
  pruneExpiredClaims(store, now);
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
}
