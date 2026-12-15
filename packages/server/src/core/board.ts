import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { Message } from 'discord.js';
import {
  ENVELOPE_VERSION,
  NEXT_MESSAGE,
  NEXT_STOPPED,
  NEXT_TIMEOUT,
  addressedTo,
  isMessageType,
  isValidTo,
  normalizeTo,
  type Attachment as BoardAttachment,
  type BoardMessage,
  type MessageType,
  type StopReason,
  type ThreadStatus,
  type WaitResult,
} from '@t3-board/shared';
import type { ServerConfig } from '../config.js';
import { audit, getProject, listProjects, type Store } from '../db/store.js';
import type { BoardDiscord } from '../discord/client.js';
import {
  archiveThread,
  deleteThreadChannel,
  ensureTags,
  getForumChannel,
  setThreadStatusTag,
} from '../discord/forum.js';
import {
  createForumPost as createForumPostViaWebhook,
  ensureWebhook,
  postToThread as postToThreadViaWebhook,
} from '../discord/webhook.js';
import type { PeerConnection } from '../net/wss.js';
import { LoopGuard } from './loopguard.js';
import { acceptInvite, createInvites, declineInvite, getPendingInvites } from './invites.js';
import {
  acquireClaim,
  advanceClaimQueues,
  listPendingClaimGrants,
  listSessionClaims,
  listSessionWaiting,
  releaseClaim,
  type ClaimGrant,
} from './claims.js';

export const deliveryEvents = new EventEmitter();
deliveryEvents.setMaxListeners(100);

function waitForDeliveryOrStop(sessionId: string, timeoutMs: number): Promise<void> {
  if (timeoutMs <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const onWake = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      deliveryEvents.off(`delivery:${sessionId}`, onWake);
      deliveryEvents.off(`stop:${sessionId}`, onWake);
      resolve();
    };
    const timer = setTimeout(onWake, timeoutMs);
    deliveryEvents.once(`delivery:${sessionId}`, onWake);
    deliveryEvents.once(`stop:${sessionId}`, onWake);
  });
}

export interface BoardTransport {
  isReady(): boolean;
  createForumPost(params: {
    projectId: string;
    forumChannelId: string;
    title: string;
    body: string;
    tags: string[];
    status: ThreadStatus;
    username: string;
  }): Promise<{ threadId: string; messageId: string }>;
  postToThread(params: {
    projectId: string;
    forumChannelId: string;
    threadId: string;
    body: string;
    username: string;
    files?: Array<string | { attachment: Buffer; name: string }>;
  }): Promise<string>;
  setThreadStatus(params: {
    forumChannelId: string;
    threadId: string;
    status: ThreadStatus;
  }): Promise<void>;
  reactToMessage(threadId: string, messageId: string, emoji: string): Promise<void>;
  fetchAttachmentBase64(url: string, maxBytes?: number): Promise<string | undefined>;
  isHumanAllowed(message: Message): Promise<boolean>;
  archiveThread?(params: { threadId: string; archived?: boolean }): Promise<void>;
  deleteThread?(params: { threadId: string }): Promise<{ deleted: boolean; alreadyGone: boolean }>;
}

export function createDiscordTransport(discord: BoardDiscord, store: Store): BoardTransport {
  return {
    isReady(): boolean {
      return Boolean(discord.client?.isReady());
    },
    async createForumPost(params): Promise<{ threadId: string; messageId: string }> {
      const forum = await getForumChannel(discord.client, params.forumChannelId);
      const tagMap = await ensureTags(forum);
      const webhook = await ensureWebhook(discord.client, forum, params.projectId, store);
      const seen = new Set<string>();
      const appliedTags: string[] = [];
      for (const name of [...params.tags, params.status]) {
        const id = tagMap.get(name.toLowerCase());
        if (id && !seen.has(id)) {
          seen.add(id);
          appliedTags.push(id);
          if (appliedTags.length >= 5) break;
        }
      }
      return createForumPostViaWebhook(webhook, forum, {
        title: params.title,
        body: params.body,
        appliedTags: appliedTags.length > 0 ? appliedTags : undefined,
        username: params.username,
      });
    },
    async postToThread(params): Promise<string> {
      const forum = await getForumChannel(discord.client, params.forumChannelId);
      const webhook = await ensureWebhook(discord.client, forum, params.projectId, store);
      return postToThreadViaWebhook(discord.client, webhook, params.threadId, params.body, {
        username: params.username,
        files: params.files,
      });
    },
    async setThreadStatus(params): Promise<void> {
      const forum = await getForumChannel(discord.client, params.forumChannelId);
      await setThreadStatusTag(discord.client, forum, params.threadId, params.status);
    },
    reactToMessage(threadId: string, messageId: string, emoji: string): Promise<void> {
      return discord.reactToMessage(threadId, messageId, emoji);
    },
    fetchAttachmentBase64(url: string, maxBytes?: number): Promise<string | undefined> {
      return discord.fetchAttachmentBase64(url, maxBytes);
    },
    isHumanAllowed(message: Message): Promise<boolean> {
      return discord.isHumanAllowed(message);
    },
    async archiveThread(params): Promise<void> {
      await archiveThread(discord.client, params.threadId, params.archived ?? true);
    },
    async deleteThread(params): Promise<{ deleted: boolean; alreadyGone: boolean }> {
      return deleteThreadChannel(discord.client, params.threadId);
    },
  };
}

/** Transport for standalone mode: no Discord, threads and messages live only in the store. */
export function createLocalTransport(): BoardTransport {
  return {
    isReady(): boolean {
      return true;
    },
    async createForumPost(): Promise<{ threadId: string; messageId: string }> {
      return {
        threadId: `thr_${randomBytes(8).toString('hex')}`,
        messageId: `msg_${randomBytes(8).toString('hex')}`,
      };
    },
    async postToThread(): Promise<string> {
      return `msg_${randomBytes(8).toString('hex')}`;
    },
    async setThreadStatus(): Promise<void> {},
    async reactToMessage(): Promise<void> {},
    async fetchAttachmentBase64(): Promise<string | undefined> {
      return undefined;
    },
    async isHumanAllowed(): Promise<boolean> {
      return false;
    },
    async archiveThread(): Promise<void> {},
    async deleteThread(): Promise<{ deleted: boolean; alreadyGone: boolean }> {
      return { deleted: false, alreadyGone: false };
    },
  };
}

interface ThreadRow {
  thread_id: string;
  project_id: string;
  title: string;
  kind_tags: string;
  status: string;
  created_by: string | null;
  created_at: number;
  last_activity: number;
  workspace_id: string;
}

interface SessionRow {
  session_id: string;
  instance_id: string;
  project_id: string;
  branch: string | null;
  head_commit: string | null;
  roles: string;
  state: string;
  stop_reason: string | null;
  last_seen: number;
  last_activity_at: number;
  created_at: number;
}

interface PeerRow {
  instance_id: string;
  owner_discord_id: string;
  display_name: string;
}

interface DeliveryRow {
  discord_message_id: string;
  thread_id: string;
  author_kind: 'human' | 'agent';
  author_id: string;
  author_name: string;
  type: string;
  to: string;
  body: string;
  refs: string;
  attachments: string;
  reply_needed: number;
  reply_to: string | null;
  envelope_version: number;
  created_at: number;
}

interface MessageRow {
  discord_message_id: string;
  thread_id: string;
  author_kind: string;
  author_id: string;
  author_name: string;
  type: string;
  to: string;
  body: string;
  refs: string;
  attachments: string;
  reply_needed: number;
  reply_to: string | null;
  envelope_version: number;
  created_at: number;
}

interface MessageInput {
  discordMessageId: string;
  threadId: string;
  authorKind: 'human' | 'agent';
  authorId: string;
  authorName: string;
  type: MessageType;
  to: string;
  body: string;
  refs: string[];
  replyNeeded: boolean;
  replyTo: string | null;
  attachments?: BoardAttachment[];
  envelopeVersion?: number;
}

const MAX_WAIT_SECONDS = 50;

const MESSAGE_COLUMNS = `m.discord_message_id, m.thread_id, m.author_kind, m.author_id, m.author_name,
  m.type, m."to" AS "to", m.body, m.refs, m.attachments, m.reply_needed, m.reply_to, m.envelope_version, m.created_at`;

function parseJsonArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function parseAttachments(raw: string | null | undefined): BoardAttachment[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: BoardAttachment[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      out.push({
        name: typeof rec.name === 'string' ? rec.name : '',
        mimeType: typeof rec.mimeType === 'string' ? rec.mimeType : 'application/octet-stream',
        size: typeof rec.size === 'number' ? rec.size : 0,
        ...(typeof rec.url === 'string' ? { url: rec.url } : {}),
        ...(typeof rec.dataBase64 === 'string' ? { dataBase64: rec.dataBase64 } : {}),
      });
    }
    return out;
  } catch {
    return [];
  }
}

function parseRoles(raw: string | null | undefined): string[] {
  return parseJsonArray(raw ?? undefined);
}

export class BoardService {
  readonly activeConnections = new Map<string, PeerConnection>();
  readonly loopGuard: LoopGuard;
  readonly transport: BoardTransport;
  /** True when running without Discord: any projectId is accepted and no forum is needed. */
  readonly standalone: boolean;

  constructor(
    private readonly config: ServerConfig,
    private readonly store: Store,
    private readonly discord?: BoardDiscord,
    transport?: BoardTransport,
  ) {
    this.loopGuard = new LoopGuard(this.store, this.config.loopGuardLimit);
    if (transport) {
      this.transport = transport;
      this.standalone = !config.discordEnabled;
    } else if (discord && config.discordEnabled) {
      this.transport = createDiscordTransport(discord, store);
      this.standalone = false;
    } else {
      this.transport = createLocalTransport();
      this.standalone = true;
    }
  }

  workspaceIdFor(conn: PeerConnection): string {
    return conn.workspaceId?.trim() || 'default';
  }

  availableProjects(workspaceId: string): Array<{ projectId: string; forumChannelId: string }> {
    if (!this.standalone) {
      return listProjects(this.store).map((p) => ({
        projectId: p.project_id,
        forumChannelId: p.forum_channel_id,
      }));
    }
    const rows = this.store
      .prepare(`
        SELECT project_id FROM threads WHERE workspace_id = ?
        UNION
        SELECT project_id FROM sessions WHERE workspace_id = ? AND project_id != 'unknown'
        ORDER BY project_id
      `)
      .all(workspaceId, workspaceId) as { project_id: string }[];
    return rows.map((r) => ({ projectId: r.project_id, forumChannelId: '' }));
  }

  onConnect(conn: PeerConnection): void {
    this.activeConnections.set(conn.sessionId, conn);
    const now = Date.now();
    this.store
      .prepare(`
        INSERT INTO sessions (session_id, instance_id, project_id, branch, head_commit, roles, state, stop_reason, last_seen, last_activity_at, created_at, workspace_id)
        VALUES (?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET
          instance_id = excluded.instance_id,
          project_id = excluded.project_id,
          branch = excluded.branch,
          head_commit = excluded.head_commit,
          roles = excluded.roles,
          state = 'active',
          stop_reason = NULL,
          last_seen = excluded.last_seen,
          last_activity_at = excluded.last_activity_at
      `)
      .run(
        conn.sessionId,
        conn.instanceId,
        conn.projectId ?? 'unknown',
        conn.branch,
        conn.headCommit,
        JSON.stringify(conn.roles ?? []),
        now,
        now,
        now,
        this.workspaceIdFor(conn),
      );
  }

  onDisconnect(conn: PeerConnection): void {
    this.activeConnections.delete(conn.sessionId);
    const now = Date.now();
    this.store
      .prepare("UPDATE sessions SET state = 'disconnected', last_seen = ? WHERE session_id = ?")
      .run(now, conn.sessionId);
    deliveryEvents.emit(`stop:${conn.sessionId}`);

    const rows = this.store
      .prepare(`
        SELECT tm.thread_id AS thread_id FROM thread_members tm
        WHERE tm.session_id = ? AND tm.left_at IS NULL
      `)
      .all(conn.sessionId) as { thread_id: string }[];
    this.closeOrphanedThreads(rows.map((r) => r.thread_id));
  }

  ensureSession(conn: PeerConnection): void {
    const now = Date.now();
    this.store
      .prepare(`
        INSERT INTO sessions (session_id, instance_id, project_id, branch, head_commit, roles, state, last_seen, last_activity_at, created_at, workspace_id)
        VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET last_seen = excluded.last_seen
      `)
      .run(
        conn.sessionId,
        conn.instanceId,
        conn.projectId ?? 'unknown',
        conn.branch,
        conn.headCommit,
        JSON.stringify(conn.roles ?? []),
        now,
        now,
        now,
        this.workspaceIdFor(conn),
      );
  }

  ensureMember(threadId: string, sessionId: string): void {
    this.store
      .prepare(`
        INSERT INTO thread_members (thread_id, session_id, joined_at, left_at)
        VALUES (?, ?, ?, NULL)
        ON CONFLICT(thread_id, session_id) DO UPDATE SET left_at = NULL, joined_at = excluded.joined_at
      `)
      .run(threadId, sessionId, Date.now());
  }

  validateEnvelope(
    conn: PeerConnection,
    params: Record<string, unknown>,
    defaultType?: MessageType,
  ): { type: MessageType; to: string };
  validateEnvelope(
    params: Record<string, unknown>,
    defaultType?: MessageType,
  ): { type: MessageType; to: string };
  validateEnvelope(a: unknown, b?: unknown, c?: unknown): { type: MessageType; to: string } {
    let conn: PeerConnection | undefined;
    let paramsRaw: unknown;
    let defaultType: MessageType | undefined;
    const isConn =
      !!a &&
      typeof a === 'object' &&
      'instanceId' in (a as Record<string, unknown>) &&
      'sessionId' in (a as Record<string, unknown>);
    if (isConn) {
      conn = a as PeerConnection;
      paramsRaw = b;
      defaultType = typeof c === 'string' ? (c as MessageType) : undefined;
    } else {
      paramsRaw = a;
      defaultType = typeof b === 'string' ? (b as MessageType) : undefined;
    }
    const params =
      paramsRaw && typeof paramsRaw === 'object'
        ? (paramsRaw as Record<string, unknown>)
        : ({} as Record<string, unknown>);
    const actor =
      conn?.instanceId ??
      (typeof params.instanceId === 'string' ? params.instanceId : 'unknown');
    const fail = (reason: string): never => {
      audit(this.store, actor, 'envelope:rejected', reason);
      throw new Error(reason);
    };

    const rawType = params.type === undefined ? defaultType : params.type;
    if (!isMessageType(rawType)) {
      fail(
        `invalid type: ${String(rawType)} (type must be a valid board message type)`,
      );
    }
    const type = rawType as MessageType;

    const to = normalizeTo(typeof params.to === 'string' ? params.to : undefined);
    if (!isValidTo(to)) {
      fail(`invalid to: ${to} (to must be a valid address)`);
    }

    if (params.envelopeVersion !== undefined && params.envelopeVersion !== ENVELOPE_VERSION) {
      fail(
        `invalid envelopeVersion: ${String(params.envelopeVersion)} (unsupported envelope version, expected ${ENVELOPE_VERSION})`,
      );
    }

    return { type, to };
  }

  async handleRpc(
    conn: PeerConnection,
    req: { method: string; params?: unknown },
  ): Promise<unknown> {
    const params =
      req.params && typeof req.params === 'object'
        ? (req.params as Record<string, unknown>)
        : ({} as Record<string, unknown>);
    let result: unknown;
    switch (req.method) {
      case 'register':
        result = this.register(conn, params);
        break;
      case 'post':
        result = await this.post(conn, params);
        break;
      case 'post_file':
        result = await this.postFile(conn, params);
        break;
      case 'reply':
        result = await this.reply(conn, params);
        break;
      case 'wait':
        result = await this.wait(conn, params);
        break;
      case 'inbox':
        result = await this.inbox(conn);
        break;
      case 'ack':
        result = this.ack(conn, params);
        break;
      case 'status':
        result = this.status(conn);
        break;
      case 'threads':
        result = this.threads(conn, params);
        break;
      case 'messages':
        result = this.messages(conn, params);
        break;
      case 'join':
        result = this.join(conn, params);
        break;
      case 'leave':
        result = await this.leave(conn, params);
        break;
      case 'close':
        result = await this.closeThread(conn, params);
        break;
      case 'delete':
        result = await this.deleteThread(conn, params);
        break;
      case 'invite':
        result = this.invite(conn, params);
        break;
      case 'accept':
        result = this.accept(conn, params);
        break;
      case 'decline':
        result = this.decline(conn, params);
        break;
      case 'claim':
        result = await this.claim(conn, params);
        break;
      case 'release':
        result = await this.release(conn, params);
        break;
      default:
        throw new Error(`method ${req.method} is not implemented yet`);
    }
    if (result && typeof result === 'object' && !Array.isArray(result)) {
      return {
        ...(result as Record<string, unknown>),
        pendingInvites: getPendingInvites(this.store, conn.sessionId),
        pendingClaimGrants: listPendingClaimGrants(this.store, conn.sessionId),
      };
    }
    return result;
  }

  // ------------------------------------------------------------------- rpc

  register(conn: PeerConnection, params: Record<string, unknown>): unknown {
    if (typeof params.projectId === 'string') conn.projectId = params.projectId;
    if (typeof params.branch === 'string') conn.branch = params.branch;
    if (typeof params.headCommit === 'string') conn.headCommit = params.headCommit;
    if (Array.isArray(params.roles)) {
      conn.roles = params.roles.filter((r): r is string => typeof r === 'string');
    }
    const now = Date.now();
    this.store
      .prepare(`
        INSERT INTO sessions (session_id, instance_id, project_id, branch, head_commit, roles, state, stop_reason, last_seen, last_activity_at, created_at, workspace_id)
        VALUES (?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET
          instance_id = excluded.instance_id,
          project_id = excluded.project_id,
          branch = excluded.branch,
          head_commit = excluded.head_commit,
          roles = excluded.roles,
          state = 'active',
          stop_reason = NULL,
          last_seen = excluded.last_seen,
          last_activity_at = excluded.last_activity_at
      `)
      .run(
        conn.sessionId,
        conn.instanceId,
        conn.projectId ?? 'unknown',
        conn.branch,
        conn.headCommit,
        JSON.stringify(conn.roles ?? []),
        now,
        now,
        now,
        this.workspaceIdFor(conn),
      );
    audit(this.store, conn.instanceId, 'board:register', conn.projectId ?? 'unknown');
    return {
      sessionId: conn.sessionId,
      instanceId: conn.instanceId,
      projectId: conn.projectId,
      workspaceId: this.workspaceIdFor(conn),
      availableProjects: this.availableProjects(this.workspaceIdFor(conn)),
    };
  }

  async post(conn: PeerConnection, params: Record<string, unknown>): Promise<unknown> {
    this.ensureSession(conn);
    const { type, to } = this.validateEnvelope(conn, params);
    const body = typeof params.body === 'string' ? params.body.trim() : '';
    if (!body) throw new Error('body is required');
    let replyTo: string | null = null;
    if (params.replyTo !== undefined) {
      if (typeof params.replyTo !== 'string') throw new Error('replyTo must be a string');
      replyTo = params.replyTo;
    }
    const refs = Array.isArray(params.refs)
      ? params.refs.filter((r): r is string => typeof r === 'string')
      : [];
    const replyNeeded = params.replyNeeded !== false;
    const tags = Array.isArray(params.tags)
      ? params.tags.filter((t): t is string => typeof t === 'string')
      : [];
    const username = this.peer(conn.instanceId)?.display_name ?? conn.instanceId;
    const wsId = this.workspaceIdFor(conn);

    let threadId: string;
    let discordMessageId: string;
    const requestedThread = typeof params.threadId === 'string' ? params.threadId : undefined;

    if (requestedThread) {
      const thread = this.thread(requestedThread, wsId);
      if (!thread) throw new Error(`unknown thread ${requestedThread}`);
      const project = this.project(thread.project_id);
      if (!project) throw new Error(`project "${thread.project_id}" has no forum configured`);
      discordMessageId = await this.transport.postToThread({
        projectId: thread.project_id,
        forumChannelId: project.forum_channel_id,
        threadId: requestedThread,
        body: this.render(type, to, body),
        username,
      });
      threadId = requestedThread;
      this.ensureMember(threadId, conn.sessionId);
      await this.syncThreadStatus(threadId, 'working');
      this.store
        .prepare('UPDATE threads SET last_activity = ? WHERE thread_id = ?')
        .run(Date.now(), threadId);
    } else {
      const projectId = this.resolveProjectId(conn, params);
      if (this.standalone && !projectId.trim()) throw new Error('projectId is required');
      const project = this.project(projectId);
      if (!project) {
        const available = listProjects(this.store).map((p) => p.project_id);
        const hint =
          available.length > 0
            ? ` Configured projects: ${available.join(', ')}. Pass workspacePath or projectId directly to board_post, or call board_register({ workspacePath: "<your repo path>" }) / board_register({ projectId: "<project_id>" }) first.`
            : ' (set DISCORD_PROJECT_FORUMS)';
        throw new Error(`project "${projectId}" has no forum configured.${hint}`);
      }
      const title =
        typeof params.title === 'string' && params.title.trim()
          ? params.title.trim()
          : body.split('\n')[0].slice(0, 100);
      const created = await this.transport.createForumPost({
        projectId,
        forumChannelId: project.forum_channel_id,
        title,
        body: this.render(type, to, body),
        tags,
        status: 'working',
        username,
      });
      threadId = created.threadId;
      discordMessageId = created.messageId;
      const now = Date.now();
      this.store
        .prepare(`
          INSERT INTO threads (thread_id, project_id, title, kind_tags, status, created_by, created_at, last_activity, workspace_id)
          VALUES (?, ?, ?, ?, 'working', ?, ?, ?, ?)
        `)
        .run(threadId, projectId, title, JSON.stringify(tags), conn.sessionId, now, now, wsId);
      this.ensureMember(threadId, conn.sessionId);
    }

    if (replyTo) {
      await this.transport.reactToMessage(threadId, replyTo, '✅');
    }

    this.insertMessage({
      discordMessageId,
      threadId,
      authorKind: 'agent',
      authorId: conn.instanceId,
      authorName: username,
      type,
      to,
      body,
      refs,
      replyNeeded,
      replyTo,
      attachments: [],
      envelopeVersion: ENVELOPE_VERSION,
    });
    this.touchSession(conn.sessionId);
    this.afterAgentPost(conn, threadId, discordMessageId, to);
    return { threadId, messageId: discordMessageId };
  }

  async postFile(conn: PeerConnection, params: Record<string, unknown>): Promise<unknown> {
    this.ensureSession(conn);
    const threadId = typeof params.threadId === 'string' ? params.threadId.trim() : '';
    if (!threadId) throw new Error('threadId is required');
    const filename = typeof params.filename === 'string' ? params.filename.trim() : '';
    if (!filename) throw new Error('filename is required');
    const mimeType = typeof params.mimeType === 'string' ? params.mimeType.trim() : '';
    if (!mimeType) throw new Error('mimeType is required');
    const dataBase64 = typeof params.dataBase64 === 'string' ? params.dataBase64 : '';
    if (!dataBase64) throw new Error('dataBase64 is required');
    const buf = Buffer.from(dataBase64, 'base64');
    if (buf.length === 0 || buf.length > 10 * 1024 * 1024) {
      throw new Error('file data must be non-empty and at most 10 MiB');
    }

    const thread = this.thread(threadId, this.workspaceIdFor(conn));
    if (!thread) throw new Error(`unknown thread ${threadId}`);
    const project = this.project(thread.project_id);
    if (!project) throw new Error(`project "${thread.project_id}" has no forum configured`);

    const caption = typeof params.caption === 'string' ? params.caption : undefined;
    const discordBody = caption ? this.render('update', 'all', caption) : `[file] ${filename}`;
    const username = this.peer(conn.instanceId)?.display_name ?? conn.instanceId;
    const discordMessageId = await this.transport.postToThread({
      projectId: thread.project_id,
      forumChannelId: project.forum_channel_id,
      threadId,
      body: discordBody,
      username,
      files: [{ attachment: buf, name: filename }],
    });

    this.insertMessage({
      discordMessageId,
      threadId,
      authorKind: 'agent',
      authorId: conn.instanceId,
      authorName: username,
      type: 'update',
      to: 'all',
      body: caption ?? `[file] ${filename}`,
      refs: [],
      replyNeeded: true,
      replyTo: null,
      attachments: [{ name: filename, mimeType, size: buf.length }],
      envelopeVersion: ENVELOPE_VERSION,
    });

    await this.syncThreadStatus(threadId, 'working');
    this.ensureMember(threadId, conn.sessionId);
    this.store
      .prepare('UPDATE threads SET last_activity = ? WHERE thread_id = ?')
      .run(Date.now(), threadId);
    this.touchSession(conn.sessionId);
    this.afterAgentPost(conn, threadId, discordMessageId, 'all');
    return { threadId, messageId: discordMessageId };
  }

  async reply(conn: PeerConnection, params: Record<string, unknown>): Promise<unknown> {
    this.ensureSession(conn);
    const messageId = typeof params.messageId === 'string' ? params.messageId : '';
    if (!messageId) throw new Error('messageId is required');
    const body = typeof params.body === 'string' ? params.body.trim() : '';
    if (!body) throw new Error('body is required');

    const wsId = this.workspaceIdFor(conn);
    const target = this.store
      .prepare(`
        SELECT m.* FROM messages m
        JOIN threads t ON t.thread_id = m.thread_id
        WHERE m.discord_message_id = ? AND t.workspace_id = ?
      `)
      .get(messageId, wsId) as MessageRow | undefined;
    if (!target) throw new Error(`unknown message ${messageId}`);

    const { type, to } = this.validateEnvelope(conn, params, 'update');

    const thread = this.thread(target.thread_id, wsId);
    if (!thread) throw new Error(`unknown thread ${target.thread_id}`);
    const project = this.project(thread.project_id);
    if (!project) throw new Error(`project "${thread.project_id}" has no forum configured`);

    const refs = Array.isArray(params.refs)
      ? params.refs.filter((r): r is string => typeof r === 'string')
      : [];
    const replyNeeded = params.replyNeeded !== false;
    const username = this.peer(conn.instanceId)?.display_name ?? conn.instanceId;

    const discordMessageId = await this.transport.postToThread({
      projectId: thread.project_id,
      forumChannelId: project.forum_channel_id,
      threadId: target.thread_id,
      body: `> _reply to ${target.author_name}_\n${this.render(type, to, body)}`,
      username,
    });

    this.insertMessage({
      discordMessageId,
      threadId: target.thread_id,
      authorKind: 'agent',
      authorId: conn.instanceId,
      authorName: username,
      type,
      to,
      body,
      refs,
      replyNeeded,
      replyTo: target.discord_message_id,
      attachments: [],
      envelopeVersion: ENVELOPE_VERSION,
    });

    await this.transport.reactToMessage(target.thread_id, target.discord_message_id, '✅');

    await this.syncThreadStatus(target.thread_id, 'working');
    this.ensureMember(target.thread_id, conn.sessionId);
    this.store
      .prepare('UPDATE threads SET last_activity = ? WHERE thread_id = ?')
      .run(Date.now(), target.thread_id);
    this.touchSession(conn.sessionId);
    this.afterAgentPost(conn, target.thread_id, discordMessageId, to);
    return { threadId: target.thread_id, messageId: discordMessageId };
  }

  async wait(conn: PeerConnection, params: Record<string, unknown>): Promise<WaitResult> {
    this.ensureSession(conn);

    for (const threadId of this.activeJoinedThreadIds(conn.sessionId)) {
      await this.syncThreadStatus(threadId, 'listening').catch(() => {});
    }

    const rawSeconds =
      typeof params.timeoutSeconds === 'number' ? params.timeoutSeconds : 25;
    const clamped = Math.min(Math.max(rawSeconds, 1), MAX_WAIT_SECONDS);
    const requestDeadline = Date.now() + clamped * 1000;

    for (;;) {
      const session = this.session(conn.sessionId);
      if (session?.stop_reason) {
        return {
          status: 'stopped',
          reason: session.stop_reason as StopReason,
          next: NEXT_STOPPED,
        };
      }
      const now = Date.now();
      if (session && now - session.created_at >= this.config.maxSessionMs) {
        this.stopSession(conn.sessionId, 'max_duration');
        return { status: 'stopped', reason: 'max_duration', next: NEXT_STOPPED };
      }
      const lastAct = session
        ? session.last_activity_at > 0
          ? session.last_activity_at
          : session.created_at
        : now;
      if (now - lastAct >= this.config.idleTimeoutMs) {
        this.stopSession(conn.sessionId, 'idle');
        return { status: 'stopped', reason: 'idle', next: NEXT_STOPPED };
      }

      const row = this.takeNextDelivery(conn.sessionId, now);
      if (row) {
        this.store
          .prepare('UPDATE sessions SET last_activity_at = ? WHERE session_id = ?')
          .run(Date.now(), conn.sessionId);
        await this.syncThreadStatus(row.thread_id, 'working');
        const message = await this.enrichMessage(this.toBoardMessage(row, conn.sessionId));
        return { status: 'message', message, next: NEXT_MESSAGE };
      }

      const stopDeadline = Math.min(
        requestDeadline,
        (session?.created_at ?? now) + this.config.maxSessionMs,
        lastAct + this.config.idleTimeoutMs,
      );
      const remaining = stopDeadline - Date.now();
      if (remaining <= 0) {
        if (Date.now() >= requestDeadline) {
          return { status: 'timeout', next: NEXT_TIMEOUT };
        }
        continue;
      }
      await waitForDeliveryOrStop(conn.sessionId, remaining);
    }
  }

  async inbox(conn: PeerConnection): Promise<unknown> {
    this.ensureSession(conn);
    const now = Date.now();
    const cutoff = now - this.config.redeliveryMs;
    const rows = this.store
      .prepare(`
        SELECT ${MESSAGE_COLUMNS} FROM deliveries d
        JOIN messages m ON m.discord_message_id = d.message_id
        WHERE d.session_id = ? AND d.acked_at IS NULL AND (d.delivered_at IS NULL OR d.delivered_at <= ?)
        ORDER BY m.created_at ASC, m.discord_message_id ASC
      `)
      .all(conn.sessionId, cutoff) as DeliveryRow[];
    const mark = this.store.prepare(
      'UPDATE deliveries SET delivered_at = ? WHERE message_id = ? AND session_id = ?',
    );
    for (const row of rows) mark.run(now, row.discord_message_id, conn.sessionId);
    if (rows.length > 0) {
      this.store
        .prepare('UPDATE sessions SET last_activity_at = ? WHERE session_id = ?')
        .run(now, conn.sessionId);
    }
    const messages: BoardMessage[] = [];
    for (const row of rows) {
      messages.push(await this.enrichMessage(this.toBoardMessage(row, conn.sessionId)));
    }
    return { messages };
  }

  ack(conn: PeerConnection, params: Record<string, unknown>): unknown {
    const messageId = typeof params.messageId === 'string' ? params.messageId : '';
    if (!messageId) throw new Error('messageId is required');
    const now = Date.now();
    const result = this.store
      .prepare(
        'UPDATE deliveries SET acked_at = ? WHERE message_id = ? AND session_id = ? AND acked_at IS NULL',
      )
      .run(now, messageId, conn.sessionId);
    if (result.changes === 0) {
      throw new Error(`no delivered message ${messageId} for this session`);
    }
    this.store
      .prepare('UPDATE sessions SET last_activity_at = ? WHERE session_id = ?')
      .run(now, conn.sessionId);
    return { ok: true };
  }

  status(conn: PeerConnection): unknown {
    this.ensureSession(conn);
    const wsId = this.workspaceIdFor(conn);
    const session = this.session(conn.sessionId);
    const threads = this.store
      .prepare(`
        SELECT t.thread_id, t.title, t.status, t.project_id FROM thread_members tm
        JOIN threads t ON t.thread_id = tm.thread_id
        WHERE tm.session_id = ? AND tm.left_at IS NULL AND t.workspace_id = ?
      `)
      .all(conn.sessionId, wsId) as { thread_id: string; title: string; status: string; project_id: string }[];
    // Expired holders advance their queues here too, so a status poll can be
    // the moment a waiting session is granted (and pushed) its claim.
    const grants = advanceClaimQueues(this.store);
    void this.notifyClaimGrants(grants);
    const claims = listSessionClaims(this.store, conn.sessionId);
    const waitingOn = listSessionWaiting(this.store, conn.sessionId, wsId);
    const pendingClaimGrants = listPendingClaimGrants(this.store, conn.sessionId);
    return {
      sessionId: conn.sessionId,
      instanceId: conn.instanceId,
      projectId: session?.project_id ?? conn.projectId,
      state: session?.state ?? 'active',
      stopReason: session?.stop_reason ?? null,
      connected: true,
      threads: threads.map((t) => ({
        threadId: t.thread_id,
        thread_id: t.thread_id,
        title: t.title,
        status: t.status,
        projectId: t.project_id,
      })),
      claims,
      waitingOn,
      pendingClaimGrants,
      workspaceId: wsId,
      availableProjects: this.availableProjects(wsId),
    };
  }

  threads(conn: PeerConnection, params: Record<string, unknown>): unknown {
    const allProjects = params.projectId === 'all';
    const projectId = allProjects ? null : this.resolveProjectId(conn, params);
    const statusParam = params.status;
    const allowed = ['listening', 'working', 'closed', 'all'] as const;
    let condition = "status != 'closed'";
    let statusValue: string | null = null;
    if (statusParam === undefined) {
      condition = "status != 'closed'";
    } else if (statusParam === 'all') {
      condition = '1 = 1';
    } else if (
      typeof statusParam === 'string' &&
      (allowed as readonly string[]).includes(statusParam)
    ) {
      condition = 'status = ?';
      statusValue = statusParam;
    } else {
      throw new Error(`invalid status ${String(statusParam)}`);
    }

    const wsId = this.workspaceIdFor(conn);
    const whereParts: string[] = ['workspace_id = ?'];
    const queryArgs: unknown[] = [wsId];
    if (!allProjects) {
      whereParts.push('project_id = ?');
      queryArgs.push(projectId);
    }
    whereParts.push(condition);
    if (statusValue !== null) queryArgs.push(statusValue);
    const whereClause = whereParts.join(' AND ');

    const rows = this.store
      .prepare(`
        SELECT thread_id, title, kind_tags, status, last_activity, project_id, created_by FROM threads
        WHERE ${whereClause}
        ORDER BY last_activity DESC LIMIT 50
      `)
      .all(...queryArgs) as {
      thread_id: string;
      title: string;
      kind_tags: string;
      status: string;
      last_activity: number;
      project_id: string;
      created_by: string | null;
    }[];

    const tagFilter =
      typeof params.tag === 'string' && params.tag.length > 0
        ? params.tag.toLowerCase()
        : null;

    const mapped = rows.map((r) => {
      const tags = parseJsonArray(r.kind_tags);
      const members = this.store
        .prepare(`
          SELECT tm.session_id AS session_id, s.instance_id AS instance_id,
                 p.display_name AS display_name, s.branch AS branch
          FROM thread_members tm
          JOIN sessions s ON s.session_id = tm.session_id
          LEFT JOIN peers p ON p.instance_id = s.instance_id
          WHERE tm.thread_id = ? AND tm.left_at IS NULL AND s.state = 'active' AND s.workspace_id = ?
          ORDER BY tm.joined_at ASC
        `)
        .all(r.thread_id, wsId) as {
        session_id: string;
        instance_id: string;
        display_name: string | null;
        branch: string | null;
      }[];
      const participants = this.threadParticipants(r.thread_id, wsId);
      return {
        threadId: r.thread_id,
        title: r.title,
        tags,
        status: r.status,
        lastActivity: r.last_activity,
        projectId: r.project_id,
        createdBy: r.created_by,
        members: members.map((m) => ({
          sessionId: m.session_id,
          instanceId: m.instance_id,
          displayName: m.display_name ?? m.instance_id,
          branch: m.branch,
          live: true,
        })),
        participants,
      };
    });

    const filtered = tagFilter
      ? mapped.filter((t) => t.tags.some((tag) => tag.toLowerCase() === tagFilter))
      : mapped;
    return { threads: filtered };
  }

  /**
   * Everyone who ever joined or posted in a thread, live members flagged.
   * Membership history survives session end, so this never filters on
   * active sessions alone (that is what `members` is for).
   */
  threadParticipants(threadId: string, wsId: string): unknown[] {
    type P = {
      sessionId: string | null;
      instanceId: string | null;
      displayName: string;
      kind: string;
      branch: string | null;
      harness: string | null;
      live: boolean;
      firstSeen: number;
    };
    const out: P[] = [];
    const byKey = new Map<string, number>();
    const memberRows = this.store
      .prepare(`
        SELECT tm.session_id AS session_id, s.instance_id AS instance_id,
               p.display_name AS display_name, s.branch AS branch, tm.joined_at AS joined_at,
               tm.left_at AS left_at, s.state AS state
        FROM thread_members tm
        JOIN sessions s ON s.session_id = tm.session_id
        LEFT JOIN peers p ON p.instance_id = s.instance_id
        WHERE tm.thread_id = ? AND s.workspace_id = ?
        ORDER BY tm.joined_at ASC
      `)
      .all(threadId, wsId) as {
      session_id: string;
      instance_id: string;
      display_name: string | null;
      branch: string | null;
      joined_at: number;
      left_at: number | null;
      state: string;
    }[];
    for (const m of memberRows) {
      const live = m.left_at === null && m.state === 'active';
      const key = `agent:${m.instance_id}`;
      const idx = byKey.get(key);
      if (idx !== undefined) {
        if (live) {
          out[idx].sessionId = m.session_id;
          out[idx].branch = m.branch;
          out[idx].live = true;
        }
        continue;
      }
      byKey.set(key, out.length);
      out.push({
        sessionId: m.session_id,
        instanceId: m.instance_id,
        displayName: m.display_name ?? m.instance_id,
        kind: 'agent',
        branch: m.branch,
        harness: null,
        live,
        firstSeen: m.joined_at,
      });
    }
    const authorRows = this.store
      .prepare(`
        SELECT author_kind, author_id, author_name, MIN(created_at) AS first_at
        FROM messages WHERE thread_id = ? GROUP BY author_kind, author_id ORDER BY first_at ASC
      `)
      .all(threadId) as { author_kind: string; author_id: string; author_name: string; first_at: number }[];
    for (const a of authorRows) {
      if (a.author_kind === 'agent') {
        const key = `agent:${a.author_id}`;
        const idx = byKey.get(key);
        if (idx !== undefined) {
          out[idx].firstSeen = Math.min(out[idx].firstSeen, a.first_at);
          continue;
        }
        byKey.set(key, out.length);
        out.push({
          sessionId: null,
          instanceId: a.author_id,
          displayName: a.author_name || a.author_id,
          kind: 'agent',
          branch: null,
          harness: null,
          live: false,
          firstSeen: a.first_at,
        });
      } else {
        const key = `human:${a.author_id}`;
        if (byKey.has(key)) continue;
        byKey.set(key, out.length);
        out.push({
          sessionId: null,
          instanceId: null,
          displayName: a.author_name || a.author_id,
          kind: 'human',
          branch: null,
          harness: null,
          live: false,
          firstSeen: a.first_at,
        });
      }
    }
    out.sort((x, y) => x.firstSeen - y.firstSeen);
    return out.map(({ firstSeen: _f, ...p }) => p);
  }

  messages(conn: PeerConnection, params: Record<string, unknown>): unknown {
    const threadId =
      typeof params.threadId === 'string' ? params.threadId.trim() : '';
    if (!threadId) throw new Error('threadId is required');
    const thread = this.thread(threadId, this.workspaceIdFor(conn));
    if (!thread) throw new Error(`unknown thread ${threadId}`);
    const rawLimit = typeof params.limit === 'number' ? params.limit : NaN;
    const limit = Number.isFinite(rawLimit)
      ? Math.min(100, Math.max(1, Math.floor(rawLimit)))
      : 30;
    const rows = this.store
      .prepare(`
        SELECT ${MESSAGE_COLUMNS} FROM messages m
        WHERE m.thread_id = ?
        ORDER BY m.created_at DESC, m.rowid DESC
        LIMIT ?
      `)
      .all(threadId, limit) as DeliveryRow[];
    const messages = [...rows]
      .reverse()
      .map((row) => this.toBoardMessage(row, conn.sessionId));
    return {
      threadId: thread.thread_id,
      projectId: thread.project_id,
      title: thread.title,
      status: thread.status,
      messages,
      participants: this.threadParticipants(threadId, this.workspaceIdFor(conn)),
    };
  }

  join(conn: PeerConnection, params: Record<string, unknown>): unknown {
    this.ensureSession(conn);
    const threadId = typeof params.threadId === 'string' ? params.threadId : '';
    const thread = threadId ? this.thread(threadId, this.workspaceIdFor(conn)) : undefined;
    if (!thread) throw new Error(`unknown thread ${threadId}`);
    this.ensureMember(thread.thread_id, conn.sessionId);
    this.touchSession(conn.sessionId);
    return { threadId: thread.thread_id, title: thread.title, status: thread.status };
  }

  async leave(conn: PeerConnection, params: Record<string, unknown>): Promise<unknown> {
    const threadId = typeof params.threadId === 'string' ? params.threadId : '';
    if (!threadId) throw new Error('threadId is required');
    if (!this.thread(threadId, this.workspaceIdFor(conn))) throw new Error(`unknown thread ${threadId}`);
    this.store
      .prepare(`
        UPDATE thread_members SET left_at = ?
        WHERE thread_id = ? AND session_id = ? AND left_at IS NULL
      `)
      .run(Date.now(), threadId, conn.sessionId);
    this.touchSession(conn.sessionId);
    if (this.countActiveMembers(threadId) === 0) {
      await this.syncThreadStatus(threadId, 'closed');
    }
    return { ok: true };
  }

  async closeThread(conn: PeerConnection, params: Record<string, unknown>): Promise<unknown> {
    const threadId = typeof params.threadId === 'string' ? params.threadId.trim() : '';
    if (!threadId) throw new Error('threadId is required');
    const thread = this.thread(threadId, this.workspaceIdFor(conn));
    if (!thread) throw new Error(`unknown thread ${threadId}`);
    this.store
      .prepare('UPDATE thread_members SET left_at = ? WHERE thread_id = ? AND left_at IS NULL')
      .run(Date.now(), threadId);
    await this.syncThreadStatus(threadId, 'closed');
    const shouldArchive = params.archive !== false;
    if (shouldArchive && this.transport.isReady() && this.transport.archiveThread) {
      await this.transport.archiveThread({ threadId, archived: true }).catch(() => {});
    }
    this.touchSession(conn.sessionId);
    audit(this.store, conn.instanceId, 'thread:closed', `${threadId} (${thread.project_id})`);
    return {
      ok: true,
      threadId,
      projectId: thread.project_id,
      status: 'closed',
      archived: shouldArchive,
    };
  }

  async deleteThread(conn: PeerConnection, params: Record<string, unknown>): Promise<unknown> {
    const threadId = typeof params.threadId === 'string' ? params.threadId.trim() : '';
    if (!threadId) throw new Error('threadId is required');
    const wsId = this.workspaceIdFor(conn);
    const thread = this.thread(threadId, wsId);
    if (!thread) throw new Error(`unknown thread ${threadId}`);

    const callerPeer = this.peer(conn.instanceId);
    const callerOwnerId = callerPeer?.owner_discord_id ?? null;

    if (thread.created_by !== null) {
      let authorized = thread.created_by === conn.sessionId;
      if (!authorized) {
        const creator = this.store
          .prepare(`
            SELECT s.instance_id AS instance_id, p.owner_discord_id AS owner_discord_id
            FROM sessions s
            LEFT JOIN peers p ON p.instance_id = s.instance_id
            WHERE s.session_id = ? AND s.workspace_id = ?
          `)
          .get(thread.created_by, wsId) as
          | { instance_id: string; owner_discord_id: string | null }
          | undefined;
        authorized =
          creator?.instance_id === conn.instanceId ||
          (Boolean(callerPeer?.owner_discord_id) &&
            callerPeer?.owner_discord_id === creator?.owner_discord_id);
      }
      if (!authorized) {
        audit(this.store, conn.instanceId, 'thread:delete:rejected', `thread ${threadId}`);
        throw new Error(
          'not authorized: only the thread creator or its owner can delete this thread',
        );
      }
    }

    if (params.force !== true) {
      const ownerInstances = new Set<string>();
      if (callerOwnerId) {
        const rows = this.store
          .prepare('SELECT instance_id FROM peers WHERE owner_discord_id = ? AND workspace_id = ?')
          .all(callerOwnerId, wsId) as { instance_id: string }[];
        for (const r of rows) ownerInstances.add(r.instance_id);
      }
      const messages = this.store
        .prepare('SELECT author_kind, author_id FROM messages WHERE thread_id = ?')
        .all(threadId) as { author_kind: string; author_id: string }[];
      let otherCount = 0;
      for (const m of messages) {
        const fromCallerSide =
          (m.author_kind === 'agent' &&
            (m.author_id === conn.instanceId ||
              (callerOwnerId && ownerInstances.has(m.author_id)))) ||
          (m.author_kind === 'human' && callerOwnerId && m.author_id === callerOwnerId);
        if (!fromCallerSide) otherCount += 1;
      }
      if (otherCount > 0) {
        throw new Error(
          `thread ${threadId} has ${otherCount} message(s) from other participants; pass force: true to delete anyway`,
        );
      }
    }

    let discordDeleted = false;
    let alreadyGone = false;
    if (this.transport.isReady() && this.transport.deleteThread) {
      const res = await this.transport.deleteThread({ threadId });
      discordDeleted = res.deleted;
      alreadyGone = res.alreadyGone;
    }

    const runCleanup = this.store.transaction(() => {
      this.store
        .prepare(
          'DELETE FROM deliveries WHERE message_id IN (SELECT discord_message_id FROM messages WHERE thread_id = ?)',
        )
        .run(threadId);
      this.store.prepare('DELETE FROM messages WHERE thread_id = ?').run(threadId);
      this.store.prepare('DELETE FROM invites WHERE thread_id = ?').run(threadId);
      this.store.prepare('DELETE FROM thread_members WHERE thread_id = ?').run(threadId);
      this.store.prepare('DELETE FROM threads WHERE thread_id = ?').run(threadId);
    });
    runCleanup();

    this.touchSession(conn.sessionId);
    audit(
      this.store,
      conn.instanceId,
      'thread:deleted',
      `${threadId} (${thread.project_id}: ${thread.title})`,
    );
    return { ok: true, threadId, projectId: thread.project_id, discordDeleted, alreadyGone };
  }

  invite(conn: PeerConnection, params: Record<string, unknown>): unknown {
    this.ensureSession(conn);
    const projectId = this.resolveProjectId(conn, params);
    const invites = createInvites(
      this.store,
      {
        sessionId: conn.sessionId,
        instanceId: conn.instanceId,
        projectId,
        workspaceId: this.workspaceIdFor(conn),
      },
      {
        threadId: typeof params.threadId === 'string' ? params.threadId : undefined,
        note: typeof params.note === 'string' ? params.note : undefined,
        to: typeof params.to === 'string' ? params.to : undefined,
      },
    );
    for (const inv of invites) {
      const peer = this.activeConnections.get(inv.toSessionId);
      if (peer) {
        try {
          peer.send({ type: 'push', event: 'invite', payload: inv });
        } catch {
          // Push is best-effort; the invite is also surfaced via pendingInvites.
        }
      }
    }
    return { invites };
  }

  accept(conn: PeerConnection, params: Record<string, unknown>): unknown {
    this.ensureSession(conn);
    const inviteId = typeof params.inviteId === 'string' ? params.inviteId : '';
    const result = acceptInvite(this.store, conn.sessionId, conn.instanceId, inviteId);
    this.touchSession(conn.sessionId);
    return result;
  }

  decline(conn: PeerConnection, params: Record<string, unknown>): unknown {
    this.ensureSession(conn);
    const inviteId = typeof params.inviteId === 'string' ? params.inviteId : '';
    return declineInvite(this.store, conn.sessionId, conn.instanceId, inviteId);
  }

  async claim(conn: PeerConnection, params: Record<string, unknown>): Promise<unknown> {
    this.ensureSession(conn);
    const projectId = this.resolveProjectId(conn, params);
    const wsId = this.workspaceIdFor(conn);
    const resource = typeof params.resource === 'string' ? params.resource : '';
    const threadId =
      typeof params.threadId === 'string' && params.threadId
        ? params.threadId
        : this.latestActiveJoinedThreadId(conn.sessionId);
    const outcome = acquireClaim(this.store, {
      workspaceId: wsId,
      projectId,
      sessionId: conn.sessionId,
      instanceId: conn.instanceId,
      resource,
      ttlMinutes: typeof params.ttlMinutes === 'number' ? params.ttlMinutes : undefined,
      threadId: threadId ?? null,
      cancel: params.cancel === true,
    });
    const res = outcome.result;
    // Grants made while advancing expired claims (possibly to this caller
    // or to other waiters) are pushed/posted before replying.
    const grantedToCaller = outcome.grants.some((g) => g.sessionId === conn.sessionId);
    await this.notifyClaimGrants(outcome.grants);
    if (res.status === 'claimed' && !grantedToCaller) {
      await this.postClaimVisibility({
        resource: res.resource,
        instanceId: conn.instanceId,
        sessionId: conn.sessionId,
        workspaceId: wsId,
        threadId: threadId ?? null,
      });
    }
    return res;
  }

  async release(conn: PeerConnection, params: Record<string, unknown>): Promise<unknown> {
    this.ensureSession(conn);
    const projectId = this.resolveProjectId(conn, params);
    const resource = typeof params.resource === 'string' ? params.resource : '';
    const outcome = releaseClaim(this.store, {
      workspaceId: this.workspaceIdFor(conn),
      projectId,
      sessionId: conn.sessionId,
      instanceId: conn.instanceId,
      resource,
    });
    await this.notifyClaimGrants(outcome.grants);
    return {
      ok: true,
      released: outcome.released,
      cancelled: outcome.cancelled,
      granted: outcome.granted
        ? {
            sessionId: outcome.granted.sessionId,
            instanceId: outcome.granted.instanceId,
            resource: outcome.granted.resource,
            projectId: outcome.granted.projectId,
            expiresAt: outcome.granted.expiresAt,
          }
        : null,
    };
  }

  /**
   * Push `claim_granted` to each granted session (same best-effort pattern as
   * message/invite/stopped pushes), wake any parked `wait`, and post the
   * usual `[claim]` visibility message in the granted thread.
   */
  private async notifyClaimGrants(grants: ClaimGrant[]): Promise<void> {
    for (const grant of grants) {
      deliveryEvents.emit(`delivery:${grant.sessionId}`);
      const peer = this.activeConnections.get(grant.sessionId);
      if (peer) {
        try {
          peer.send({
            type: 'push',
            event: 'claim_granted',
            payload: {
              resource: grant.resource,
              projectId: grant.projectId,
              threadId: grant.threadId,
              expiresAt: grant.expiresAt,
              sessionId: grant.sessionId,
            },
          });
        } catch {
          // Best-effort push; pendingClaimGrants on the next RPC still surfaces it.
        }
      }
      await this.postClaimVisibility(grant);
    }
  }

  private async postClaimVisibility(target: {
    resource: string;
    instanceId: string;
    sessionId: string;
    workspaceId: string;
    threadId: string | null;
  }): Promise<void> {
    if (!this.transport.isReady()) return;
    try {
      const threadId = target.threadId ?? this.latestActiveJoinedThreadId(target.sessionId);
      if (!threadId) return;
      const thread = this.thread(threadId, target.workspaceId);
      if (!thread) return;
      const project = this.project(thread.project_id);
      if (!project) return;
      const username = this.peer(target.instanceId)?.display_name ?? target.instanceId;
      await this.transport.postToThread({
        projectId: thread.project_id,
        forumChannelId: project.forum_channel_id,
        threadId,
        body: `[claim] ${target.resource}`,
        username,
      });
    } catch {
      // Claim visibility post is best-effort; the claim itself already succeeded.
    }
  }

  // --------------------------------------------------------------- inbound

  /** Human messages in registered threads become deliveries. */
  async onDiscordMessage(message: Message): Promise<void> {
    if (message.author.bot || !message.inGuild()) return;
    const channel = message.channel;
    if (!channel.isThread()) return;
    const thread = this.thread(channel.id);
    if (!thread) return; // inbound only into registered threads (invariant 2)
    if (!(await this.transport.isHumanAllowed(message))) {
      audit(this.store, message.author.username, 'message:rejected', `thread ${channel.id}`);
      return;
    }

    if (/^(stop|done)[.!]?$/i.test(message.content.trim())) {
      const matched = this.store
        .prepare(`
          SELECT s.session_id AS session_id
          FROM thread_members tm
          JOIN sessions s ON s.session_id = tm.session_id
          JOIN peers p ON p.instance_id = s.instance_id
          WHERE tm.thread_id = ? AND tm.left_at IS NULL AND s.state = 'active'
            AND p.owner_discord_id = ?
        `)
        .all(thread.thread_id, message.author.id) as { session_id: string }[];
      if (matched.length > 0) {
        for (const row of matched) {
          this.stopSession(row.session_id, 'stop');
        }
        audit(
          this.store,
          message.author.username,
          'session:stopped-by-owner',
          `thread ${thread.thread_id}`,
        );
        await this.transport.reactToMessage(thread.thread_id, message.id, '🛑');
        return;
      }
    }

    const attachments: BoardAttachment[] = Array.from(message.attachments.values()).map((a) => ({
      name: a.name,
      mimeType: a.contentType ?? 'application/octet-stream',
      size: a.size,
      url: a.url,
    }));
    const body =
      message.content ||
      (attachments.length > 0 ? '[attachments]' : '[empty message]');
    const inserted = this.insertMessage({
      discordMessageId: message.id,
      threadId: thread.thread_id,
      authorKind: 'human',
      authorId: message.author.id,
      authorName: message.member?.displayName ?? message.author.username,
      type: 'human',
      to: 'all',
      body,
      refs: [],
      replyNeeded: true,
      replyTo: message.reference?.messageId ?? null,
      attachments,
      envelopeVersion: ENVELOPE_VERSION,
    });
    if (!inserted) return;
    audit(this.store, message.author.username, 'message:human', `thread ${thread.thread_id}`);
    this.store
      .prepare('UPDATE threads SET last_activity = ? WHERE thread_id = ?')
      .run(Date.now(), thread.thread_id);
    // A human posting resets any loop_guard-paused sessions in this thread so
    // the human reply is always delivered ("until a human posts").
    this.store
      .prepare(`
        UPDATE sessions SET state = 'active', stop_reason = NULL, last_activity_at = ?
        WHERE state = 'stopped' AND stop_reason = 'loop_guard'
          AND session_id IN (
            SELECT session_id FROM thread_members WHERE thread_id = ? AND left_at IS NULL
          )
      `)
      .run(Date.now(), thread.thread_id);
    this.fanOut(thread.thread_id, message.id, 'all', null);
    await this.transport.reactToMessage(thread.thread_id, message.id, '👀');
  }

  // ---------------------------------------------------------- slash commands

  handleSlashStatus(): string {
    const projects = listProjects(this.store);
    const lines: string[] = ['**t3-board**'];
    lines.push('Projects:');
    if (projects.length === 0) {
      lines.push('• no projects configured');
    } else {
      for (const p of projects) {
        lines.push(`• ${p.project_id} → <#${p.forum_channel_id}>`);
      }
    }

    const sessions = this.store
      .prepare(`
        SELECT s.session_id AS session_id, s.instance_id AS instance_id,
               s.branch AS branch, p.display_name AS display_name,
               (
                 SELECT COUNT(*) FROM thread_members tm
                 WHERE tm.session_id = s.session_id AND tm.left_at IS NULL
               ) AS thread_count
        FROM sessions s
        LEFT JOIN peers p ON p.instance_id = s.instance_id
        WHERE s.state = 'active'
        ORDER BY s.created_at ASC
      `)
      .all() as {
      session_id: string;
      instance_id: string;
      branch: string | null;
      display_name: string | null;
      thread_count: number;
    }[];
    lines.push('Active sessions:');
    if (sessions.length === 0) {
      lines.push('• none');
    } else {
      for (const s of sessions) {
        const name = s.display_name ?? s.instance_id;
        const branch = s.branch ? ` branch ${s.branch}` : '';
        lines.push(
          `• ${name} (${s.instance_id})${branch} — ${s.thread_count} thread(s) [${s.session_id}]`,
        );
      }
    }

    const now = Date.now();
    const claims = this.store
      .prepare(
        'SELECT resource, project_id, session_id, expires_at FROM claims WHERE expires_at > ? ORDER BY expires_at ASC',
      )
      .all(now) as {
      resource: string;
      project_id: string;
      session_id: string;
      expires_at: number;
    }[];
    lines.push('Active claims:');
    if (claims.length === 0) {
      lines.push('• none');
    } else {
      for (const c of claims) {
        lines.push(`• ${c.resource} (${c.project_id}) by ${c.session_id}`);
      }
    }
    return lines.join('\n');
  }

  handleSlashStop(userId: string, threadId: string | null, agentInstanceId?: string): string {
    let rows: { session_id: string }[] = [];
    if (agentInstanceId) {
      rows = this.store
        .prepare(`
          SELECT session_id FROM sessions
          WHERE instance_id = ? AND state = 'active'
          ORDER BY created_at ASC
        `)
        .all(agentInstanceId) as { session_id: string }[];
    } else if (threadId) {
      rows = this.store
        .prepare(`
          SELECT s.session_id AS session_id
          FROM thread_members tm
          JOIN sessions s ON s.session_id = tm.session_id
          WHERE tm.thread_id = ? AND tm.left_at IS NULL AND s.state = 'active'
          ORDER BY tm.joined_at ASC
        `)
        .all(threadId) as { session_id: string }[];
    } else {
      rows = this.store
        .prepare(`
          SELECT s.session_id AS session_id
          FROM sessions s
          JOIN peers p ON p.instance_id = s.instance_id
          WHERE p.owner_discord_id = ? AND s.state = 'active'
          ORDER BY s.created_at ASC
        `)
        .all(userId) as { session_id: string }[];
    }

    for (const row of rows) {
      this.stopSession(row.session_id, 'stop');
    }
    audit(
      this.store,
      userId,
      'command:stop',
      rows.length > 0 ? rows.map((r) => r.session_id).join(',') : 'no active sessions matched',
    );
    if (rows.length === 0) {
      return 'No active sessions matched.';
    }
    return `Stopped ${rows.length} session(s): ${rows.map((r) => r.session_id).join(', ')}`;
  }

  // --------------------------------------------------------------- helpers

  render(type: MessageType, to: string, body: string): string {
    const tag = to === 'all' ? `**[${type}]**` : `**[${type} → ${to}]**`;
    return `${tag} ${body}`;
  }

  insertMessage(input: MessageInput): boolean {
    const result = this.store
      .prepare(`
        INSERT OR IGNORE INTO messages
          (discord_message_id, thread_id, author_kind, author_id, author_name, type, "to", body, refs, attachments, reply_needed, reply_to, envelope_version, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        input.discordMessageId,
        input.threadId,
        input.authorKind,
        input.authorId,
        input.authorName,
        input.type,
        input.to,
        input.body,
        JSON.stringify(input.refs),
        JSON.stringify(input.attachments ?? []),
        input.replyNeeded ? 1 : 0,
        input.replyTo,
        input.envelopeVersion ?? ENVELOPE_VERSION,
        Date.now(),
      );
    return result.changes > 0;
  }

  fanOut(
    threadId: string,
    messageId: string,
    to: string,
    excludeSessionId: string | null,
  ): void {
    const msgRow = this.store
      .prepare(`SELECT ${MESSAGE_COLUMNS} FROM messages m WHERE m.discord_message_id = ?`)
      .get(messageId) as DeliveryRow | undefined;
    const thread = this.thread(threadId);
    const members = this.store
      .prepare(`
        SELECT tm.session_id, s.instance_id, s.roles FROM thread_members tm
        JOIN sessions s ON s.session_id = tm.session_id
        LEFT JOIN threads t ON t.thread_id = tm.thread_id
        WHERE tm.thread_id = ? AND tm.left_at IS NULL AND s.state = 'active'
          AND (t.thread_id IS NULL OR s.workspace_id = t.workspace_id)
      `)
      .all(threadId) as { session_id: string; instance_id: string; roles: string }[];
    for (const member of members) {
      if (member.session_id === excludeSessionId) continue;
      const roles = parseRoles(member.roles);
      if (!addressedTo(to, member.instance_id, roles)) continue;
      const inserted = this.store
        .prepare('INSERT OR IGNORE INTO deliveries (message_id, session_id) VALUES (?, ?)')
        .run(messageId, member.session_id);
      if (inserted.changes > 0) {
        deliveryEvents.emit(`delivery:${member.session_id}`);
        const peer = this.activeConnections.get(member.session_id);
        if (peer && msgRow) {
          try {
            const payload = {
              ...this.toBoardMessage(msgRow, member.session_id),
              projectId: thread?.project_id ?? null,
              threadTitle: thread?.title ?? null,
              to: msgRow.to,
            };
            peer.send({ type: 'push', event: 'message', payload });
          } catch {
            // Best-effort push; delivery row remains queued for inbox/wait.
          }
        }
      }
    }
  }

  takeNextDelivery(sessionId: string, now: number = Date.now()): DeliveryRow | undefined {
    const cutoff = now - this.config.redeliveryMs;
    const row = this.store
      .prepare(`
        SELECT ${MESSAGE_COLUMNS} FROM deliveries d
        JOIN messages m ON m.discord_message_id = d.message_id
        WHERE d.session_id = ? AND d.acked_at IS NULL AND (d.delivered_at IS NULL OR d.delivered_at <= ?)
        ORDER BY m.created_at ASC, m.discord_message_id ASC
        LIMIT 1
      `)
      .get(sessionId, cutoff) as DeliveryRow | undefined;
    if (row) {
      this.store
        .prepare('UPDATE deliveries SET delivered_at = ? WHERE message_id = ? AND session_id = ?')
        .run(now, row.discord_message_id, sessionId);
    }
    return row;
  }

  toBoardMessage(row: DeliveryRow, sessionId: string): BoardMessage {
    const session = this.session(sessionId);
    const ownerId = session ? (this.peer(session.instance_id)?.owner_discord_id ?? null) : null;
    return {
      id: row.discord_message_id,
      threadId: row.thread_id,
      from: {
        kind: row.author_kind,
        name: row.author_name,
        instanceId: row.author_kind === 'agent' ? row.author_id : null,
        isOwner: row.author_kind === 'human' && row.author_id === ownerId,
      },
      type: row.type as MessageType,
      body: row.body,
      refs: parseJsonArray(row.refs),
      replyNeeded: Boolean(row.reply_needed),
      replyTo: row.reply_to,
      attachments: parseAttachments(row.attachments),
      envelopeVersion: row.envelope_version ?? ENVELOPE_VERSION,
      createdAt: row.created_at,
    };
  }

  async enrichMessage(message: BoardMessage): Promise<BoardMessage> {
    for (const attachment of message.attachments) {
      if (
        attachment.mimeType.startsWith('image/') &&
        attachment.url &&
        !attachment.dataBase64
      ) {
        try {
          const dataBase64 = await this.transport.fetchAttachmentBase64(attachment.url);
          if (dataBase64) attachment.dataBase64 = dataBase64;
        } catch {
          // Best-effort enrichment; metadata is still delivered.
        }
      }
    }
    return message;
  }

  stopSession(sessionId: string, reason: StopReason): void {
    this.store
      .prepare("UPDATE sessions SET state = 'stopped', stop_reason = ?, last_seen = ? WHERE session_id = ?")
      .run(reason, Date.now(), sessionId);
    const peer = this.activeConnections.get(sessionId);
    if (peer) {
      try {
        peer.send({ type: 'push', event: 'stopped', payload: { reason } });
      } catch {
        // Best-effort push; local wait loop also wakes on the stop event below.
      }
    }
    deliveryEvents.emit(`stop:${sessionId}`);
    const rows = this.store
      .prepare(`
        SELECT tm.thread_id AS thread_id FROM thread_members tm
        WHERE tm.session_id = ? AND tm.left_at IS NULL
      `)
      .all(sessionId) as { thread_id: string }[];
    this.closeOrphanedThreads(rows.map((r) => r.thread_id));
  }

  private closeOrphanedThreads(threadIds: string[]): void {
    for (const threadId of threadIds) {
      if (this.countActiveMembers(threadId) === 0) {
        void this.syncThreadStatus(threadId, 'closed');
      }
    }
  }

  async syncThreadStatus(threadId: string, status: ThreadStatus): Promise<void> {
    this.store
      .prepare('UPDATE threads SET status = ? WHERE thread_id = ?')
      .run(status, threadId);
    if (!this.transport.isReady()) return;
    const thread = this.thread(threadId);
    if (!thread) return;
    const project = this.project(thread.project_id);
    if (!project) return;
    try {
      await this.transport.setThreadStatus({
        forumChannelId: project.forum_channel_id,
        threadId,
        status,
      });
    } catch {
      // Best-effort Discord tag sync.
    }
  }

  thread(threadId: string, workspaceId?: string): ThreadRow | undefined {
    if (workspaceId !== undefined) {
      return this.store
        .prepare('SELECT * FROM threads WHERE thread_id = ? AND workspace_id = ?')
        .get(threadId, workspaceId) as ThreadRow | undefined;
    }
    return this.store.prepare('SELECT * FROM threads WHERE thread_id = ?').get(threadId) as
      | ThreadRow
      | undefined;
  }

  session(sessionId: string): SessionRow | undefined {
    return this.store.prepare('SELECT * FROM sessions WHERE session_id = ?').get(sessionId) as
      | SessionRow
      | undefined;
  }

  peer(instanceId: string): PeerRow | undefined {
    return this.store.prepare('SELECT * FROM peers WHERE instance_id = ?').get(instanceId) as
      | PeerRow
      | undefined;
  }

  project(projectId: string):
    | { project_id: string; forum_channel_id: string; webhook_id: string | null; webhook_token: string | null }
    | undefined {
    if (this.standalone) {
      return projectId.trim()
        ? { project_id: projectId, forum_channel_id: '', webhook_id: null, webhook_token: null }
        : undefined;
    }
    return getProject(this.store, projectId);
  }

  touchSession(sessionId: string): void {
    this.store
      .prepare('UPDATE sessions SET last_activity_at = ? WHERE session_id = ?')
      .run(Date.now(), sessionId);
  }

  projectIdFor(conn: PeerConnection): string {
    return conn.projectId ?? this.session(conn.sessionId)?.project_id ?? 'unknown';
  }

  resolveProjectId(conn: PeerConnection, params: Record<string, unknown>): string {
    if (typeof params.projectId === 'string' && params.projectId.trim()) {
      return params.projectId.trim();
    }
    return this.projectIdFor(conn);
  }

  activeJoinedThreadIds(sessionId: string): string[] {
    const rows = this.store
      .prepare(`
        SELECT tm.thread_id AS thread_id FROM thread_members tm
        JOIN sessions s ON s.session_id = tm.session_id
        WHERE tm.session_id = ? AND tm.left_at IS NULL AND s.state = 'active'
        ORDER BY tm.joined_at ASC
      `)
      .all(sessionId) as { thread_id: string }[];
    return rows.map((r) => r.thread_id);
  }

  activeJoinedSessionIds(threadId: string): string[] {
    const rows = this.store
      .prepare(`
        SELECT tm.session_id AS session_id FROM thread_members tm
        JOIN sessions s ON s.session_id = tm.session_id
        WHERE tm.thread_id = ? AND tm.left_at IS NULL AND s.state = 'active'
        ORDER BY tm.joined_at ASC
      `)
      .all(threadId) as { session_id: string }[];
    return rows.map((r) => r.session_id);
  }

  latestActiveJoinedThreadId(sessionId: string): string | undefined {
    const row = this.store
      .prepare(`
        SELECT t.thread_id AS thread_id
        FROM thread_members tm
        JOIN threads t ON t.thread_id = tm.thread_id
        JOIN sessions s ON s.session_id = tm.session_id
        WHERE tm.session_id = ? AND tm.left_at IS NULL AND s.state = 'active'
        ORDER BY tm.joined_at DESC, t.last_activity DESC
        LIMIT 1
      `)
      .get(sessionId) as { thread_id: string } | undefined;
    return row?.thread_id;
  }

  countActiveMembers(threadId: string): number {
    const row = this.store
      .prepare(`
        SELECT COUNT(*) AS c FROM thread_members tm
        JOIN sessions s ON s.session_id = tm.session_id
        WHERE tm.thread_id = ? AND tm.left_at IS NULL AND s.state = 'active'
      `)
      .get(threadId) as { c: number } | undefined;
    return row?.c ?? 0;
  }

  afterAgentPost(
    conn: PeerConnection,
    threadId: string,
    discordMessageId: string,
    to: string,
  ): void {
    const others = this.activeJoinedSessionIds(threadId).filter((sid) => sid !== conn.sessionId);
    if (others.length === 0) return;
    const { tripped } = this.loopGuard.checkAfterAgentPost(threadId);
    if (tripped) {
      audit(this.store, conn.instanceId, 'loop_guard:tripped', threadId);
      for (const sid of this.activeJoinedSessionIds(threadId)) {
        this.stopSession(sid, 'loop_guard');
      }
      return;
    }
    this.fanOut(threadId, discordMessageId, to, conn.sessionId);
  }
}
