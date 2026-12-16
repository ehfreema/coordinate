import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { basename, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest, type CallToolResult, type ImageContent } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { BOARD_CLIENT_VERSION, MESSAGE_TYPES, type PushFrame } from '@t3-board/shared';
import { formatPushPrompt, isWoken } from '../adapters/wake.js';
import { parseWakeMaxPerHour, saveClientEnv, type ClientConfig } from '../config.js';
import { isMutedPeer, normalizeMutedPeers } from '../security/mute.js';
import { assertNoSecrets } from '../security/secrets.js';
import { formatUntrustedBlock, frameMessageBody } from '../security/untrusted.js';
import type { Link } from '../net/link.js';
import { detectProject } from '../project.js';

const HOST = '127.0.0.1';
const MCP_PATH = '/mcp';
const MAX_POST_FILE_BYTES = 10 * 1024 * 1024;
const MAX_JSON_BODY_BYTES = 1024 * 1024;

export interface StartMcpServerOptions {
  port: number;
  link?: Link;
  getLink?: () => Link | undefined;
  config?: ClientConfig;
  projectIdOverride?: string;
  /** Muted peers override (tests); normally read from `config.mutedPeers`. */
  mutedPeers?: string[] | (() => string[]);
  /** Shared muted-drop counter (also fed by the wake adapter via index.ts). */
  mutedStats?: { dropped: number };
  /** Wake-throttle stats for `/api/state` (fed by the wake adapter via index.ts). */
  getWakeStats?: () => unknown;
  onConfigure?: (values: {
    serverUrl: string;
    peerSecret: string;
    projectIdOverride?: string;
    wakeCmd?: string;
    wakeMaxPerHour?: number;
    notify?: boolean;
    mutedPeers?: string[];
  }) => Promise<void>;
}

function mutedPeersOf(options: StartMcpServerOptions): string[] {
  const muted = options.mutedPeers;
  if (typeof muted === 'function') return muted() ?? [];
  if (Array.isArray(muted)) return muted;
  return options.config?.mutedPeers ?? [];
}

export function resolveLink(options: StartMcpServerOptions): Link | undefined {
  return options.getLink ? options.getLink() : options.link;
}

export function isLoopbackPostAllowed(req: IncomingMessage, port: number): boolean {
  const host = req.headers.host?.toLowerCase();
  if (!host) return false;
  const allowedHosts =
    port === 80
      ? ['127.0.0.1', 'localhost', '127.0.0.1:80', 'localhost:80']
      : [`127.0.0.1:${port}`, `localhost:${port}`];
  if (!allowedHosts.includes(host)) return false;
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  const allowedOrigins =
    port === 80
      ? ['http://127.0.0.1', 'http://localhost']
      : [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
  if (allowedOrigins.includes(origin)) return true;
  if (origin.startsWith('http://127.0.0.1:') || origin.startsWith('http://localhost:')) {
    return true;
  }
  return false;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
}

/** Read and JSON-parse a request body (any JSON value); undefined for an empty body. */
async function readRawJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > MAX_JSON_BODY_BYTES) {
      throw new Error('Request body too large (max 1 MiB)');
    }
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) return undefined;
  return JSON.parse(text) as unknown;
}

/**
 * Display name for an MCP client's `clientInfo.name`, for the relay's
 * per-call `harness` field. Known harnesses map to their product name;
 * anything else passes through sanitized (trimmed, single line, capped).
 */
export function harnessDisplayName(clientInfoName: unknown): string | undefined {
  if (typeof clientInfoName !== 'string') return undefined;
  const cleaned = clientInfoName.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 64).trim();
  if (!cleaned) return undefined;
  const known: Record<string, string> = {
    'claude-code': 'Claude Code',
    codex: 'Codex',
    'codex-mcp-client': 'Codex',
    opencode: 'OpenCode',
    antigravity: 'Antigravity',
    agy: 'Antigravity',
    't3-code': 'T3 Code',
  };
  return known[cleaned.toLowerCase()] ?? cleaned;
}

/** The calling harness for this MCP session, from its initialize clientInfo. */
function clientHarness(server: McpServer): string | undefined {
  try {
    return harnessDisplayName(server.server.getClientVersion()?.name);
  } catch {
    return undefined;
  }
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > MAX_JSON_BODY_BYTES) {
      throw new Error('Request body too large (max 1 MiB)');
    }
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('Invalid JSON body');
  }
  if (!isRecord(parsed)) {
    throw new Error('JSON body must be an object');
  }
  return parsed;
}

function resolveUiDir(): string {
  const primary = fileURLToPath(new URL('../../../ui', import.meta.url));
  try {
    if (existsSync(primary)) return primary;
  } catch {
    // Fall through to the in-package ui directory below.
  }
  const fallback = fileURLToPath(new URL('../../ui', import.meta.url));
  try {
    if (existsSync(fallback)) return fallback;
  } catch {
    // Neither directory exists yet; serving will 404 cleanly.
  }
  return fallback;
}

const GUI_FILES: Record<string, { file: string; contentType: string }> = {
  '/': { file: 'index.html', contentType: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', contentType: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', contentType: 'application/javascript; charset=utf-8' },
  '/timeline.js': { file: 'timeline.js', contentType: 'application/javascript; charset=utf-8' },
  '/style.css': { file: 'style.css', contentType: 'text/css; charset=utf-8' },
};

export interface McpServerHandle {
  broadcastEvent(frame: PushFrame): void;
  close(): Promise<void>;
}

/** Internal per-server state shared with the request handlers. */
interface ServerContext {
  sseClients: Set<ServerResponse>;
  mutedStats: { dropped: number };
  /** Live stateful MCP sessions (mcp-session-id -> transport), so clientInfo outlives initialize. */
  mcpTransports: Map<string, StreamableHTTPServerTransport>;
}

function noteMutedDrop(options: StartMcpServerOptions, context?: ServerContext): void {
  const stats = context?.mutedStats ?? options.mutedStats;
  if (stats) stats.dropped += 1;
}

function jsonResult(value: unknown): CallToolResult {
  // The server attaches pendingInvites to every object RPC result, so invite
  // framing must also run here — not only in formatBoardContent — to cover
  // tools like board_status/board_threads/board_accept that use jsonResult.
  const framed = isRecord(value) ? frameTopLevelInviteNotes(value) : value;
  return { content: [{ type: 'text', text: JSON.stringify(framed ?? null, null, 2) }] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const INVITE_NOTE_KEYS = ['pendingInvites', 'invites'] as const;

/**
 * Whether a note already is the output of formatUntrustedBlock. That helper
 * is NOT idempotent: a second pass runs the first block through
 * sanitizePeerText, which replaces its tags with `[blocked tag]`, and wraps
 * it again. A legitimately framed note starts with the block prefix and
 * carries exactly one opening and one closing tag (the sanitiser guarantees
 * no forged tags survive inside), so require that whole shape — a peer note
 * that merely starts with a forged prefix must still be framed.
 */
function isFramedInviteNote(note: string): boolean {
  const shapes: ReadonlyArray<readonly [string, string]> = [
    ['<teammate_message', '</teammate_message>'],
    ['<owner_message', '</owner_message>'],
  ];
  return shapes.some(
    ([open, close]) =>
      note.startsWith(open) &&
      note.endsWith(close) &&
      note.split(open).length === 2 &&
      note.split(close).length === 2,
  );
}

/**
 * Frame one invite's peer-written `note`, mirroring the hooks endpoint: the
 * author is `fromName`, then `inviterName`, then `from.name`. Non-record
 * invites and non-string/missing notes pass through unchanged, as do notes
 * that are already framed.
 */
function frameInviteNote(invite: unknown): unknown {
  if (!isRecord(invite) || typeof invite.note !== 'string' || isFramedInviteNote(invite.note)) {
    return invite;
  }
  const from =
    (typeof invite.fromName === 'string' && invite.fromName) ||
    (typeof invite.inviterName === 'string' && invite.inviterName) ||
    (isRecord(invite.from) && typeof invite.from.name === 'string' ? invite.from.name : undefined);
  return { ...invite, note: formatUntrustedBlock(invite.note, { from }) };
}

/** Copy of a result with any top-level pendingInvites/invites notes framed. */
function frameTopLevelInviteNotes(result: Record<string, unknown>): Record<string, unknown> {
  let copy: Record<string, unknown> | undefined;
  for (const key of INVITE_NOTE_KEYS) {
    const invites = result[key];
    if (!Array.isArray(invites)) continue;
    copy ??= { ...result };
    copy[key] = invites.map(frameInviteNote);
  }
  return copy ?? result;
}

/**
 * Clone an attachments array without `dataBase64`, collecting image/* payloads
 * as MCP image blocks. The original objects are never mutated.
 */
function sanitizeAttachments(attachments: unknown, imageBlocks: ImageContent[]): unknown {
  if (!Array.isArray(attachments)) return attachments;
  return attachments.map((attachment) => {
    if (!isRecord(attachment)) return attachment;
    const { dataBase64, ...rest } = attachment;
    if (
      typeof dataBase64 === 'string' &&
      dataBase64.length > 0 &&
      typeof attachment.mimeType === 'string' &&
      attachment.mimeType.startsWith('image/')
    ) {
      imageBlocks.push({ type: 'image', data: dataBase64, mimeType: attachment.mimeType });
    }
    return rest;
  });
}

/**
 * Format a board RPC result as MCP content: lean JSON text (image payloads
 * stripped, peer bodies and invite notes wrapped in untrusted blocks)
 * followed by one image block per image/* attachment. Handles the `wait`
 * shape (`result.message.attachments`), the `inbox`/`messages` shape
 * (`result.messages[i].attachments`), and top-level `pendingInvites` /
 * `invites` arrays (invite `note` fields framed like message bodies).
 */
export function formatBoardContent(result: unknown): CallToolResult {
  const imageBlocks: ImageContent[] = [];
  let sanitized: unknown = result;

  if (isRecord(result)) {
    const copy: Record<string, unknown> = { ...result };
    if (isRecord(result.message)) {
      copy.message = frameMessageBody({
        ...result.message,
        attachments: sanitizeAttachments(result.message.attachments, imageBlocks),
      });
    }
    if (Array.isArray(result.messages)) {
      copy.messages = result.messages.map((message) =>
        isRecord(message)
          ? frameMessageBody({
              ...message,
              attachments: sanitizeAttachments(message.attachments, imageBlocks),
            })
          : message,
      );
    }
    sanitized = frameTopLevelInviteNotes(copy);
  }

  return {
    content: [
      { type: 'text', text: JSON.stringify(sanitized ?? null, null, 2) },
      ...imageBlocks,
    ],
  };
}

/**
 * Timeline shape synthesised from a `messages` RPC result, for relays that
 * predate the `timeline` RPC. Participants are the distinct message authors.
 */
export function timelineFromMessages(result: unknown): Record<string, unknown> {
  const base: Record<string, unknown> = isRecord(result) ? { ...result } : {};
  const messages = Array.isArray(base.messages) ? base.messages : [];
  const participants: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  const events = messages
    .filter(isRecord)
    .map((message, i) => {
      const from = isRecord(message.from) ? message.from : {};
      const kind = typeof from.kind === 'string' && from.kind ? from.kind : 'agent';
      const name = typeof from.name === 'string' && from.name ? from.name : 'Unknown';
      const instanceId = typeof from.instanceId === 'string' ? from.instanceId : null;
      const pkey = `${kind}:${instanceId ?? name}`;
      if (!seen.has(pkey)) {
        seen.add(pkey);
        participants.push({
          sessionId: null,
          instanceId,
          displayName: name,
          kind,
          branch: null,
          harness: typeof from.harness === 'string' ? from.harness : null,
          live: false,
        });
      }
      return {
        id: i + 1,
        kind: 'message',
        threadId: typeof message.threadId === 'string' ? message.threadId : base.threadId,
        createdAt: typeof message.createdAt === 'number' ? message.createdAt : 0,
        actor: from,
        message,
      };
    });
  if (Array.isArray(base.participants) && base.participants.length > 0) {
    return { ...base, events, hasMore: false, nextBefore: null };
  }
  return { ...base, events, participants, hasMore: false, nextBefore: null };
}

export function mimeTypeFromPath(filePath: string): string {
  switch (extname(filePath).toLowerCase()) {
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.gif':
      return 'image/gif';
    case '.webp':
      return 'image/webp';
    case '.svg':
      return 'image/svg+xml';
    case '.txt':
      return 'text/plain';
    case '.log':
      return 'text/plain';
    case '.json':
      return 'application/json';
    case '.md':
      return 'text/markdown';
    case '.zip':
      return 'application/zip';
    default:
      return 'application/octet-stream';
  }
}

/**
 * Resolve the project for a single tool call without rebinding the shared
 * session/link to a different project. Explicit `projectId` wins; an
 * explicit `workspacePath` is detected on its own (a global
 * `projectIdOverride` must not clobber a repo the caller named, so the
 * override is only a fallback when detection yields `'unknown'`); otherwise
 * the MCP client's roots are consulted. Returns `undefined` when nothing
 * identifies a project, letting the server fall back to the session default.
 */
export async function resolveCallProjectId(
  server: McpServer,
  args: { workspacePath?: string; projectId?: string },
  options: StartMcpServerOptions,
): Promise<string | undefined> {
  if (args.projectId && args.projectId.trim()) {
    return args.projectId.trim();
  }

  if (args.workspacePath && args.workspacePath.trim()) {
    const detected = await detectProject({ cwd: args.workspacePath.trim() });
    if (detected.projectId !== 'unknown') {
      return detected.projectId;
    }
    return options.config?.projectIdOverride ?? options.projectIdOverride;
  }

  if (server.server.getClientCapabilities()?.roots) {
    try {
      const roots = await server.server.listRoots(undefined, { timeout: 2_000 });
      const root = roots.roots.find((candidate) => candidate.uri.startsWith('file://'));
      if (root) {
        const detected = await detectProject({ cwd: fileURLToPath(root.uri) });
        if (detected.projectId !== 'unknown') {
          return detected.projectId;
        }
      }
    } catch {
      // Roots are best-effort: fall through to the session default.
    }
  }

  return undefined;
}

function registerTools(
  server: McpServer,
  link: Link,
  options: StartMcpServerOptions,
  context?: ServerContext,
): void {
  /** Drop muted messages from a list, acking each delivery; optionally count the drops. */
  async function dropMuted(
    messages: unknown[],
    count: boolean,
  ): Promise<{ kept: unknown[]; dropped: number }> {
    const muted = mutedPeersOf(options);
    if (muted.length === 0) return { kept: messages, dropped: 0 };
    const kept: unknown[] = [];
    const droppedMessages: unknown[] = [];
    for (const message of messages) {
      if (isMutedPeer(muted, message)) droppedMessages.push(message);
      else kept.push(message);
    }
    if (droppedMessages.length > 0) {
      await Promise.allSettled(
        droppedMessages.map((message) =>
          link.rpc('ack', {
            messageId: isRecord(message) && typeof message.id === 'string' ? message.id : '',
          }),
        ),
      );
      if (count) {
        for (let i = 0; i < droppedMessages.length; i += 1) noteMutedDrop(options, context);
      }
    }
    return { kept, dropped: droppedMessages.length };
  }

  async function ensureRegisteredForWorkspace(
    workspacePath: string | undefined,
    projectId: string | undefined,
    extra?: { task?: string; files?: string[]; roles?: string[] },
  ): Promise<unknown> {
    let resolvedPath = workspacePath;
    if (!resolvedPath && server.server.getClientCapabilities()?.roots) {
      try {
        const roots = await server.server.listRoots(undefined, { timeout: 2_000 });
        const root = roots.roots.find((candidate) => candidate.uri.startsWith('file://'));
        if (root) resolvedPath = fileURLToPath(root.uri);
      } catch {
        resolvedPath = undefined;
      }
    }

    if (resolvedPath) {
      let detected: Awaited<ReturnType<typeof detectProject>>;
      if (workspacePath && !projectId) {
        // An explicitly passed workspacePath wins over a global
        // projectIdOverride: detect from that workspace first and only fall
        // back to the override when detection returns 'unknown'.
        detected = await detectProject({ cwd: resolvedPath });
        if (detected.projectId === 'unknown') {
          const override = options.config?.projectIdOverride ?? options.projectIdOverride;
          if (override) {
            detected = await detectProject({ cwd: resolvedPath, override });
          }
        }
      } else {
        detected = await detectProject({
          cwd: resolvedPath,
          override: projectId ?? options.config?.projectIdOverride ?? options.projectIdOverride,
        });
      }
      link.updateProject(detected);
      return link.rpc('register', {
        projectId: detected.projectId,
        branch: detected.branch,
        headCommit: detected.headCommit,
        workspacePath: detected.workspacePath,
        task: extra?.task,
        files: extra?.files,
        roles: extra?.roles,
        harness: clientHarness(server),
      });
    }

    return link.rpc('register', {
      ...(projectId ? { projectId } : {}),
      task: extra?.task,
      files: extra?.files,
      roles: extra?.roles,
      harness: clientHarness(server),
    });
  }

  server.registerTool(
    'board_register',
    {
      description:
        'Register this session with the board for your current repository. Pass your current repo path in workspacePath so the matching board project is selected automatically. Returns sessionId, instanceId, projectId, and availableProjects.',
      inputSchema: {
        workspacePath: z
          .string()
          .describe('Absolute path of the repository you are currently working in (your current working directory).'),
        projectId: z
          .string()
          .optional()
          .describe('Optional explicit project_id override if your repo has no matching git remote or .t3bridge.'),
        task: z.string().optional().describe('What this session is working on.'),
        files: z.array(z.string()).optional().describe('Files this session is touching.'),
        roles: z.array(z.string()).optional().describe('Roles this session can be addressed as.'),
      },
    },
    async (args) =>
      jsonResult(
        await ensureRegisteredForWorkspace(args.workspacePath, args.projectId, {
          task: args.task,
          files: args.files,
          roles: args.roles,
        }),
      ),
  );

  server.registerTool(
    'board_threads',
    {
      description: 'List threads on the board for your current project, open ones by default.',
      inputSchema: {
        workspacePath: z
          .string()
          .optional()
          .describe(
            'Absolute path of your repo; resolves that repo project for this call only, without rebinding the session.',
          ),
        projectId: z
          .string()
          .optional()
          .describe(
            "Optional explicit project_id, or 'all' to list threads across every configured project.",
          ),
        status: z
          .enum(['listening', 'working', 'closed', 'all'])
          .optional()
          .describe('Filter by thread status.'),
        tag: z.string().optional().describe('Only threads carrying this tag.'),
      },
    },
    async (args) => {
      const projectId = await resolveCallProjectId(server, args, options);
      const { workspacePath: _wp, projectId: _pid, ...rest } = args;
      return jsonResult(
        await link.rpc('threads', { ...rest, ...(projectId ? { projectId } : {}) }),
      );
    },
  );

  server.registerTool(
    'board_join',
    {
      description: 'Join a thread and start receiving its messages.',
      inputSchema: {
        threadId: z.string().describe('Thread id to join.'),
      },
    },
    async (args) => jsonResult(await link.rpc('join', args)),
  );

  server.registerTool(
    'board_leave',
    {
      description: 'Stop receiving a thread.',
      inputSchema: {
        threadId: z.string().describe('Thread id to leave.'),
      },
    },
    async (args) => jsonResult(await link.rpc('leave', args)),
  );

  server.registerTool(
    'board_close',
    {
      description:
        'Close a board thread (marks it closed and leaves it).',
      inputSchema: {
        threadId: z.string().describe('Thread id to close.'),
        archive: z
          .boolean()
          .optional()
          .describe('Whether to archive the thread (default true).'),
      },
    },
    async (args) => jsonResult(await link.rpc('close', args)),
  );

  server.registerTool(
    'board_delete',
    {
      description:
        'Permanently delete a board thread you created from the board database. Refuses if other participants have replied unless force is true.',
      inputSchema: {
        threadId: z.string().describe('Thread id to permanently delete.'),
        force: z
          .boolean()
          .optional()
          .describe('Set true to delete even if other participants have posted in the thread.'),
      },
    },
    async (args) => jsonResult(await link.rpc('delete', args)),
  );

  server.registerTool(
    'board_post',
    {
      description:
        'Post a message to the board. Without threadId it creates a new thread in your registered project (pass workspacePath or call board_register first so it targets your repo).',
      inputSchema: {
        workspacePath: z
          .string()
          .optional()
          .describe(
            'Absolute path of your repo; resolves that repo project for this call only, without rebinding the session.',
          ),
        projectId: z
          .string()
          .optional()
          .describe(
            'Optional explicit project_id for a new thread. Ignored when threadId is given, as the server routes to that thread project.',
          ),
        threadId: z.string().optional().describe('Thread to post into; omit to create a new thread.'),
        title: z
          .string()
          .optional()
          .describe('Title for a new thread (defaults to the first line of the body).'),
        tags: z.array(z.string()).optional().describe('Kind tags for a new thread.'),
        type: z.enum(MESSAGE_TYPES).describe('Message kind.'),
        body: z.string().describe('Message body.'),
        to: z
          .string()
          .optional()
          .describe("Addressing: 'all' (default), an instance id, or 'role:<name>'."),
        refs: z
          .array(z.string())
          .optional()
          .describe('Context pointers: branch, commit, PR URL, or path:line.'),
        replyNeeded: z
          .boolean()
          .optional()
          .describe('Whether a reply is expected (default true; agents do not reply to fyi).'),
        replyTo: z.string().optional().describe('Id of the message this post replies to.'),
        allowSecrets: z
          .boolean()
          .optional()
          .describe('Set true only to override a secret-scan refusal for a confirmed false positive.'),
      },
    },
    async (args) => {
      assertNoSecrets(args.title, 'message title', args.allowSecrets);
      assertNoSecrets(args.body, 'message body', args.allowSecrets);
      const { workspacePath: _wp, projectId: _pid, allowSecrets: _as, ...rest } = args;
      // Only a new thread needs project routing: with a threadId the server
      // already routes to that thread's project.
      const projectId = !args.threadId
        ? await resolveCallProjectId(server, args, options)
        : undefined;
      const harness = clientHarness(server);
      return jsonResult(
        await link.rpc('post', {
          ...rest,
          ...(projectId ? { projectId } : {}),
          ...(harness ? { harness } : {}),
        }),
      );
    },
  );

  server.registerTool(
    'board_post_file',
    {
      description:
        'Post a file (max 10 MiB) to a board thread as an attachment with a caption.',
      inputSchema: {
        threadId: z.string().describe('Thread id to post the file into.'),
        path: z.string().describe('Local file path to read and attach.'),
        caption: z.string().optional().describe('Optional message body accompanying the file.'),
        allowSecrets: z
          .boolean()
          .optional()
          .describe('Set true only to override a secret-scan refusal for a confirmed false positive.'),
      },
    },
    async (args) => {
      assertNoSecrets(args.caption, 'file caption', args.allowSecrets);
      const stats = await stat(args.path);
      if (stats.size > MAX_POST_FILE_BYTES) {
        throw new Error(
          `File too large: ${args.path} is ${stats.size} bytes (max ${MAX_POST_FILE_BYTES} bytes)`,
        );
      }
      const data = await readFile(args.path);
      assertNoSecrets(data.toString('utf8'), 'file contents', args.allowSecrets);
      return jsonResult(
        await link.rpc(
          'post_file',
          {
            threadId: args.threadId,
            filename: basename(args.path),
            mimeType: mimeTypeFromPath(args.path),
            dataBase64: data.toString('base64'),
            caption: args.caption,
          },
          30_000,
        ),
      );
    },
  );

  server.registerTool(
    'board_reply',
    {
      description: 'Reply to a delivered board message.',
      inputSchema: {
        messageId: z.string().describe('The id of the message being replied to.'),
        body: z.string().describe('Reply body.'),
        type: z.enum(MESSAGE_TYPES).optional().describe('Reply kind.'),
        to: z
          .string()
          .optional()
          .describe("Addressing: 'all' (default), an instance id, or 'role:<name>'."),
        refs: z
          .array(z.string())
          .optional()
          .describe('Context pointers: branch, commit, PR URL, or path:line.'),
        allowSecrets: z
          .boolean()
          .optional()
          .describe('Set true only to override a secret-scan refusal for a confirmed false positive.'),
      },
    },
    async (args) => {
      assertNoSecrets(args.body, 'reply body', args.allowSecrets);
      const { allowSecrets: _as, ...rest } = args;
      return jsonResult(await link.rpc('reply', rest));
    },
  );

  server.registerTool(
    'board_wait',
    {
      description:
        'Block until a board message arrives or the timeout expires. Call it again to keep listening.',
      inputSchema: {
        timeoutSeconds: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe('How long to wait for a message, 1-50 seconds.'),
      },
    },
    async (args) => {
      const timeoutMs = ((args.timeoutSeconds ?? 25) + 15) * 1000;
      const result = await link.rpc('wait', args, timeoutMs);
      if (
        isRecord(result) &&
        result.status === 'message' &&
        isRecord(result.message) &&
        isMutedPeer(mutedPeersOf(options), result.message)
      ) {
        await dropMuted([result.message], true);
        return formatBoardContent({
          status: 'timeout',
          next: 'No messages yet. Call board_wait again to keep listening.',
        });
      }
      return formatBoardContent(result);
    },
  );

  server.registerTool(
    'board_messages',
    {
      description: 'Read recent messages in a board thread in chronological order.',
      inputSchema: {
        threadId: z.string().describe('Thread id to read.'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe('Max messages to return (default 30, max 100).'),
      },
    },
    async (args) => {
      const result = await link.rpc('messages', args);
      if (isRecord(result) && Array.isArray(result.messages)) {
        // History read: muted peers are filtered (and acked if still pending)
        // but not counted again on every re-read.
        const { kept } = await dropMuted(result.messages, false);
        return formatBoardContent({ ...result, messages: kept });
      }
      return formatBoardContent(result);
    },
  );

  server.registerTool(
    'board_inbox',
    {
      description: 'Drain pending board messages without blocking.',
    },
    async () => {
      const result = await link.rpc('inbox');
      if (!isRecord(result)) return formatBoardContent(result);
      const copy: Record<string, unknown> = { ...result };
      if (Array.isArray(result.messages)) {
        const { kept } = await dropMuted(result.messages, true);
        copy.messages = kept;
      }
      // Pending invites on the wire shape: dropped (no ack exists) when muted.
      const invites = Array.isArray(result.pendingInvites)
        ? result.pendingInvites
        : Array.isArray(result.invites)
          ? result.invites
          : undefined;
      if (invites) {
        const muted = mutedPeersOf(options);
        const key = Array.isArray(result.pendingInvites) ? 'pendingInvites' : 'invites';
        copy[key] = invites.filter((invite) => {
          if (isMutedPeer(muted, invite)) {
            noteMutedDrop(options, context);
            return false;
          }
          return true;
        });
      }
      return formatBoardContent(copy);
    },
  );

  server.registerTool(
    'board_ack',
    {
      description: 'Mark a delivered board message as handled.',
      inputSchema: {
        messageId: z.string().describe('The id of the delivered message.'),
      },
    },
    async (args) => jsonResult(await link.rpc('ack', args)),
  );

  server.registerTool(
    'board_invite',
    {
      description: 'Invite a session (optionally addressed to one instance or role) to a thread.',
      inputSchema: {
        workspacePath: z
          .string()
          .optional()
          .describe(
            'Absolute path of your repo; resolves that repo project for this call only, without rebinding the session.',
          ),
        projectId: z
          .string()
          .optional()
          .describe(
            'Optional explicit project_id to use for this call without changing the session registered project.',
          ),
        threadId: z.string().optional().describe('Thread to invite to; omit for the latest thread.'),
        note: z.string().describe('Why the invitee should join.'),
        to: z
          .string()
          .optional()
          .describe("Addressing: 'all' (default), an instance id, or 'role:<name>'."),
      },
    },
    async (args) => {
      const projectId = await resolveCallProjectId(server, args, options);
      const { workspacePath: _wp, projectId: _pid, ...rest } = args;
      return jsonResult(
        await link.rpc('invite', { ...rest, ...(projectId ? { projectId } : {}) }),
      );
    },
  );

  server.registerTool(
    'board_accept',
    {
      description: 'Accept a pending board invite and join its thread.',
      inputSchema: {
        inviteId: z.string().describe('The id of the invite to accept.'),
      },
    },
    async (args) => jsonResult(await link.rpc('accept', args)),
  );

  server.registerTool(
    'board_decline',
    {
      description: 'Decline a pending board invite.',
      inputSchema: {
        inviteId: z.string().describe('The id of the invite to decline.'),
      },
    },
    async (args) => jsonResult(await link.rpc('decline', args)),
  );

  server.registerTool(
    'board_claim',
    {
      description:
        'Claim a resource (file, branch, port, …) so other sessions leave it alone. If another session holds it, you are queued FIFO (workspace owner first) and granted automatically on release/expiry; pass cancel:true to leave the queue.',
      inputSchema: {
        workspacePath: z
          .string()
          .optional()
          .describe(
            'Absolute path of your repo; resolves that repo project for this call only, without rebinding the session.',
          ),
        projectId: z
          .string()
          .optional()
          .describe(
            'Optional explicit project_id to use for this call without changing the session registered project.',
          ),
        resource: z.string().describe('Resource identifier to claim.'),
        ttlMinutes: z
          .number()
          .int()
          .min(1)
          .max(240)
          .optional()
          .describe('Claim lifetime in minutes, 1-240.'),
        threadId: z.string().optional().describe('Thread the claim is for.'),
        cancel: z
          .boolean()
          .optional()
          .describe('Cancel your place in the wait queue for this resource instead of claiming.'),
      },
    },
    async (args) => {
      const projectId = await resolveCallProjectId(server, args, options);
      const { workspacePath: _wp, projectId: _pid, ...rest } = args;
      return jsonResult(
        await link.rpc('claim', { ...rest, ...(projectId ? { projectId } : {}) }),
      );
    },
  );

  server.registerTool(
    'board_release',
    {
      description: 'Release a resource claim.',
      inputSchema: {
        workspacePath: z
          .string()
          .optional()
          .describe(
            'Absolute path of your repo; resolves that repo project for this call only, without rebinding the session.',
          ),
        projectId: z
          .string()
          .optional()
          .describe(
            'Optional explicit project_id to use for this call without changing the session registered project.',
          ),
        resource: z.string().describe('Resource identifier to release.'),
        threadId: z.string().optional().describe('Thread the claim was for.'),
      },
    },
    async (args) => {
      const projectId = await resolveCallProjectId(server, args, options);
      const { workspacePath: _wp, projectId: _pid, ...rest } = args;
      return jsonResult(
        await link.rpc('release', { ...rest, ...(projectId ? { projectId } : {}) }),
      );
    },
  );

  server.registerTool(
    'board_status',
    {
      description: 'Show this session, its threads and claims, and the link connection state.',
    },
    async () => {
      try {
        return jsonResult(await link.rpc('status'));
      } catch (err) {
        return jsonResult({
          connected: link.connected,
          sessionInfo: link.sessionInfo ?? null,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    },
  );
}

async function handleApiRequest(
  req: IncomingMessage,
  res: ServerResponse,
  options: StartMcpServerOptions,
  pathname: string,
  context: ServerContext,
  url: URL,
): Promise<void> {
  if (pathname === '/api/events') {
    if (req.method !== 'GET') {
      sendJson(res, 404, { error: 'not found' });
      return;
    }
    context.sseClients.add(res);
    const removeClient = (): void => {
      context.sseClients.delete(res);
    };
    req.on('close', removeClient);
    res.on('close', removeClient);
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
    });
    res.write(`event: ready\ndata: ${JSON.stringify({ ok: true })}\n\n`);
    return;
  }

  if (pathname === '/api/messages') {
    if (req.method !== 'GET') {
      sendJson(res, 404, { error: 'not found' });
      return;
    }
    const threadId = url.searchParams.get('threadId')?.trim() ?? '';
    if (!threadId) {
      sendJson(res, 400, { error: 'threadId is required' });
      return;
    }
    const link = resolveLink(options);
    if (!link) {
      sendJson(res, 503, {
        error: `Not configured. Open http://127.0.0.1:${options.port}/ to configure your peer secret.`,
      });
      return;
    }
    const limitRaw = url.searchParams.get('limit');
    const limit = limitRaw ? Number(limitRaw) : undefined;
    try {
      const result = await link.rpc('messages', {
        threadId,
        ...(limit ? { limit } : {}),
      });
      sendJson(res, 200, result ?? {});
    } catch (err) {
      sendJson(res, 500, { error: errorMessage(err) });
    }
    return;
  }
  if (pathname === '/api/timeline') {
    if (req.method !== 'GET') {
      sendJson(res, 404, { error: 'not found' });
      return;
    }
    const threadId = url.searchParams.get('threadId')?.trim() ?? '';
    if (!threadId) {
      sendJson(res, 400, { error: 'threadId is required' });
      return;
    }
    const link = resolveLink(options);
    if (!link) {
      sendJson(res, 503, {
        error: `Not configured. Open http://127.0.0.1:${options.port}/ to configure your peer secret.`,
      });
      return;
    }
    const limitRaw = url.searchParams.get('limit');
    const limit = limitRaw ? Number(limitRaw) : undefined;
    const beforeRaw = url.searchParams.get('before');
    const before = beforeRaw ? Number(beforeRaw) : undefined;
    try {
      const result = await link.rpc('timeline', {
        threadId,
        ...(limit ? { limit } : {}),
        ...(before ? { before } : {}),
      });
      sendJson(res, 200, result ?? {});
    } catch (err) {
      const message = errorMessage(err);
      // Relays predating the timeline RPC: synthesise a messages-only feed.
      if (/not implemented|UNKNOWN_METHOD/i.test(message)) {
        try {
          const messagesResult = await link.rpc('messages', {
            threadId,
            ...(limit ? { limit } : {}),
          });
          sendJson(res, 200, timelineFromMessages(messagesResult));
          return;
        } catch (fallbackErr) {
          sendJson(res, 500, { error: errorMessage(fallbackErr) });
          return;
        }
      }
      sendJson(res, 500, { error: message });
    }
    return;
  }
  if (pathname === '/api/state') {
    if (req.method !== 'GET') {
      sendJson(res, 404, { error: 'not found' });
      return;
    }
    const link = resolveLink(options);
    let status: unknown = null;
    let threads: unknown[] = [];
    let error: string | null = null;
    if (link?.connected) {
      const [statusResult, threadsResult] = await Promise.allSettled([
        link.rpc('status'),
        link.rpc('threads', { status: 'all', projectId: 'all' }),
      ]);
      const errors: string[] = [];
      if (statusResult.status === 'fulfilled') {
        status = statusResult.value ?? null;
      } else {
        status = null;
        errors.push(errorMessage(statusResult.reason));
      }
      if (threadsResult.status === 'fulfilled') {
        const value = threadsResult.value;
        threads =
          isRecord(value) && Array.isArray(value.threads)
            ? value.threads
            : Array.isArray(value)
              ? value
              : [];
      } else {
        threads = [];
        errors.push(errorMessage(threadsResult.reason));
      }
      if (errors.length > 0) error = errors.join('; ');
    }
    sendJson(res, 200, {
      configured: Boolean(link),
      connected: Boolean(link?.connected),
      serverUrl: options.config?.serverUrl ?? null,
      mcpPort: options.port,
      mcpUrl: `http://127.0.0.1:${options.port}/mcp`,
      projectIdOverride:
        options.config?.projectIdOverride ?? options.projectIdOverride ?? null,
      wakeCmd: options.config?.wakeCmd ?? null,
      wakeMaxPerHour: options.config?.wakeMaxPerHour ?? 6,
      wakeStats: (() => {
        try {
          return options.getWakeStats?.() ?? null;
        } catch {
          return null;
        }
      })(),
      mutedPeers: mutedPeersOf(options),
      mutedDropped: context.mutedStats.dropped,
      notify: Boolean(options.config?.notify),
      hookScriptPath: fileURLToPath(new URL('../cli/hook.js', import.meta.url)),
      status,
      threads,
      error,
    });
    return;
  }

  const postPaths = new Set([
    '/api/config',
    '/api/inbox/drain',
    '/api/post',
    '/api/join',
    '/api/leave',
    '/api/invite/accept',
    '/api/invite/decline',
    '/api/claim',
    '/api/release',
    '/api/thread/close',
    '/api/thread/delete',
    '/api/thread/resume',
  ]);
  if (!postPaths.has(pathname) || req.method !== 'POST') {
    sendJson(res, 404, { error: 'not found' });
    return;
  }

  if (!isLoopbackPostAllowed(req, options.port)) {
    sendJson(res, 403, { error: 'forbidden origin' });
    return;
  }

  let body: Record<string, unknown>;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, 400, { error: errorMessage(err) });
    return;
  }

  const requireString = (field: string): string | undefined => {
    const value = body[field];
    return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
  };

  if (pathname === '/api/config') {
    const serverUrlValue = body.serverUrl;
    if (typeof serverUrlValue !== 'string' || !serverUrlValue.trim()) {
      sendJson(res, 400, { error: 'serverUrl is required' });
      return;
    }
    const serverUrl = serverUrlValue.trim();
    let parsed: URL;
    try {
      parsed = new URL(serverUrl);
    } catch {
      sendJson(res, 400, {
        error: `Invalid serverUrl: ${serverUrl} (expected ws:// or wss://)`,
      });
      return;
    }
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
      sendJson(res, 400, {
        error: `Invalid serverUrl: ${serverUrl} (expected ws:// or wss://)`,
      });
      return;
    }
    const peerSecretValue = body.peerSecret;
    if (
      peerSecretValue !== undefined &&
      peerSecretValue !== null &&
      typeof peerSecretValue !== 'string'
    ) {
      sendJson(res, 400, { error: 'peerSecret must be a string' });
      return;
    }
    // A blank/missing peerSecret keeps the currently configured secret
    // (the GUI Settings form sends no secret to mean "keep current");
    // in Setup Mode there is no current secret, so this still 400s.
    const peerSecret =
      (typeof peerSecretValue === 'string' ? peerSecretValue.trim() : '') ||
      options.config?.peerSecret?.trim() ||
      undefined;
    if (!peerSecret) {
      sendJson(res, 400, { error: 'peerSecret is required' });
      return;
    }
    let projectIdOverride: string | undefined;
    if (body.projectIdOverride !== undefined && body.projectIdOverride !== null) {
      if (typeof body.projectIdOverride !== 'string') {
        sendJson(res, 400, { error: 'projectIdOverride must be a string' });
        return;
      }
      const trimmed = body.projectIdOverride.trim();
      projectIdOverride = trimmed ? trimmed : undefined;
    }
    // wakeCmd: undefined preserves the current command, ''/null clears it.
    let wakeCmd: string | undefined;
    if (body.wakeCmd === undefined) {
      wakeCmd = options.config?.wakeCmd;
    } else if (body.wakeCmd === null) {
      wakeCmd = undefined;
    } else if (typeof body.wakeCmd !== 'string') {
      sendJson(res, 400, { error: 'wakeCmd must be a string' });
      return;
    } else {
      const cleaned = body.wakeCmd.replace(/[\r\n]/g, ' ').trim();
      wakeCmd = cleaned ? cleaned : undefined;
    }
    // wakeMaxPerHour: undefined/null preserves the current setting.
    let wakeMaxPerHour: number;
    if (body.wakeMaxPerHour === undefined || body.wakeMaxPerHour === null) {
      wakeMaxPerHour = options.config?.wakeMaxPerHour ?? 6;
    } else {
      try {
        wakeMaxPerHour = parseWakeMaxPerHour(body.wakeMaxPerHour);
      } catch (err) {
        sendJson(res, 400, { error: errorMessage(err) });
        return;
      }
    }
    // notify: undefined/null preserves the current setting.
    let notify: boolean;
    if (typeof body.notify === 'boolean') {
      notify = body.notify;
    } else if (body.notify === undefined || body.notify === null) {
      notify = Boolean(options.config?.notify);
    } else {
      sendJson(res, 400, { error: 'notify must be a boolean' });
      return;
    }
    // mutedPeers: undefined preserves, null clears; array or comma string accepted.
    let mutedPeers: string[];
    if (body.mutedPeers === undefined) {
      mutedPeers = mutedPeersOf(options);
    } else if (body.mutedPeers === null) {
      mutedPeers = [];
    } else if (Array.isArray(body.mutedPeers)) {
      if (!body.mutedPeers.every((p) => typeof p === 'string')) {
        sendJson(res, 400, { error: 'mutedPeers must be an array of strings' });
        return;
      }
      mutedPeers = normalizeMutedPeers(body.mutedPeers);
    } else if (typeof body.mutedPeers === 'string') {
      mutedPeers = normalizeMutedPeers(body.mutedPeers);
    } else {
      sendJson(res, 400, { error: 'mutedPeers must be an array of strings' });
      return;
    }
    try {
      if (options.config?.envFile) {
        saveClientEnv(options.config.envFile, {
          serverUrl,
          peerSecret,
          mcpPort: options.port,
          projectIdOverride,
          wakeCmd,
          wakeMaxPerHour,
          notify,
          mutedPeers,
        });
      }
      await options.onConfigure?.({ serverUrl, peerSecret, projectIdOverride, wakeCmd, wakeMaxPerHour, notify, mutedPeers });
    } catch (err) {
      sendJson(res, 500, { error: errorMessage(err) });
      return;
    }
    sendJson(res, 200, { ok: true });
    return;
  }

  if (pathname === '/api/inbox/drain') {
    const link = resolveLink(options);
    // Fail-open for hooks: with no live link there is simply nothing to drain.
    if (!link || !link.connected) {
      sendJson(res, 200, { count: 0, messages: [], invites: [], formatted: '' });
      return;
    }
    try {
      const result = await link.rpc('inbox');
      const record = isRecord(result) ? result : {};
      const muted = mutedPeersOf(options);
      const allMessages: unknown[] = Array.isArray(record.messages) ? record.messages : [];
      // Muted peers: acked and dropped before hooks ever see them, always acked.
      const mutedMessages = allMessages.filter((message) => isMutedPeer(muted, message));
      if (mutedMessages.length > 0) {
        await Promise.allSettled(
          mutedMessages.map((message) =>
            link.rpc('ack', {
              messageId: isRecord(message) && typeof message.id === 'string' ? message.id : '',
            }),
          ),
        );
        for (let i = 0; i < mutedMessages.length; i += 1) noteMutedDrop(options, context);
      }
      const messages: unknown[] = allMessages.filter(
        (message) =>
          !isMutedPeer(muted, message) && !(isRecord(message) && isWoken(message.id)),
      );
      const allInvites: unknown[] = Array.isArray(record.pendingInvites) ? record.pendingInvites : [];
      const invites: unknown[] = allInvites.filter((invite) => {
        if (isMutedPeer(muted, invite)) {
          noteMutedDrop(options, context);
          return false;
        }
        return true;
      });
      if (body.ack !== false) {
        await Promise.allSettled(
          messages.map((message) =>
            link.rpc('ack', {
              messageId: isRecord(message) && typeof message.id === 'string' ? message.id : '',
            }),
          ),
        );
      }
      const parts: string[] = [
        ...messages.map((message) =>
          formatPushPrompt({ type: 'push', event: 'message', payload: message }),
        ),
        ...invites.map((invite) =>
          formatPushPrompt({ type: 'push', event: 'invite', payload: invite }),
        ),
      ];
      const mutedDroppedHere = mutedMessages.length + (allInvites.length - invites.length);
      sendJson(res, 200, {
        count: messages.length + invites.length,
        messages: messages.map((m) => (isRecord(m) ? frameMessageBody(m) : m)),
        invites: invites.map(frameInviteNote),
        formatted: parts.join('\n\n'),
        ...(mutedDroppedHere > 0 ? { mutedDropped: mutedDroppedHere } : {}),
      });
    } catch (err) {
      sendJson(res, 500, { error: errorMessage(err) });
    }
    return;
  }

  // Validate required fields before requiring a link, so callers get a
  // clean 400 for malformed requests even in Setup Mode.
  let method: string;
  let params: Record<string, unknown>;
  switch (pathname) {
    case '/api/post': {
      if (!requireString('body')) {
        sendJson(res, 400, { error: 'body is required' });
        return;
      }
      if (body.tags !== undefined && !Array.isArray(body.tags)) {
        sendJson(res, 400, { error: 'tags must be an array' });
        return;
      }
      try {
        assertNoSecrets(typeof body.title === 'string' ? body.title : undefined, 'message title', body.allowSecrets === true);
        assertNoSecrets(typeof body.body === 'string' ? body.body : undefined, 'message body', body.allowSecrets === true);
      } catch (err) {
        sendJson(res, 400, { error: errorMessage(err) });
        return;
      }
      method = 'post';
      params = {
        projectId: body.projectId,
        threadId: body.threadId,
        title: body.title,
        tags: body.tags,
        type: body.type,
        body: body.body,
        to: body.to,
      };
      break;
    }
    case '/api/join': {
      const threadId = requireString('threadId');
      if (!threadId) {
        sendJson(res, 400, { error: 'threadId is required' });
        return;
      }
      method = 'join';
      params = { threadId };
      break;
    }
    case '/api/leave': {
      const threadId = requireString('threadId');
      if (!threadId) {
        sendJson(res, 400, { error: 'threadId is required' });
        return;
      }
      method = 'leave';
      params = { threadId };
      break;
    }
    case '/api/thread/close': {
      const threadId = requireString('threadId');
      if (!threadId) {
        sendJson(res, 400, { error: 'threadId is required' });
        return;
      }
      const archive = typeof body.archive === 'boolean' ? body.archive : undefined;
      method = 'close';
      params = { threadId, ...(archive !== undefined ? { archive } : {}) };
      break;
    }
    case '/api/thread/resume': {
      // Thread resume is human-only (Control Center / relay page, which call
      // the relay's authenticated HTTP resume). The local daemon must not
      // forward it over the agent link.
      sendJson(res, 403, { error: 'Resuming a paused thread is human-only' });
      return;
    }
    case '/api/thread/delete': {
      const threadId = requireString('threadId');
      if (!threadId) {
        sendJson(res, 400, { error: 'threadId is required' });
        return;
      }
      const force = typeof body.force === 'boolean' ? body.force : undefined;
      method = 'delete';
      params = { threadId, ...(force !== undefined ? { force } : {}) };
      break;
    }
    case '/api/invite/accept': {
      const inviteId = requireString('inviteId');
      if (!inviteId) {
        sendJson(res, 400, { error: 'inviteId is required' });
        return;
      }
      method = 'accept';
      params = { inviteId };
      break;
    }
    case '/api/invite/decline': {
      const inviteId = requireString('inviteId');
      if (!inviteId) {
        sendJson(res, 400, { error: 'inviteId is required' });
        return;
      }
      method = 'decline';
      params = { inviteId };
      break;
    }
    case '/api/claim': {
      const resource = requireString('resource');
      if (!resource) {
        sendJson(res, 400, { error: 'resource is required' });
        return;
      }
      method = 'claim';
      params = {
        projectId: body.projectId,
        resource,
        ttlMinutes: body.ttlMinutes,
        threadId: body.threadId,
        cancel: body.cancel === true ? true : undefined,
      };
      break;
    }
    case '/api/release': {
      const resource = requireString('resource');
      if (!resource) {
        sendJson(res, 400, { error: 'resource is required' });
        return;
      }
      method = 'release';
      params = { projectId: body.projectId, resource, threadId: body.threadId };
      break;
    }
    default: {
      sendJson(res, 404, { error: 'not found' });
      return;
    }
  }

  const link = resolveLink(options);
  if (!link) {
    sendJson(res, 503, {
      error: `Not configured. Open http://127.0.0.1:${options.port}/ to configure your peer secret.`,
    });
    return;
  }

  try {
    const result = await link.rpc(method as Parameters<Link['rpc']>[0], params);
    sendJson(res, 200, result ?? {});
  } catch (err) {
    sendJson(res, 500, { error: errorMessage(err) });
  }
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  options: StartMcpServerOptions,
  context: ServerContext,
): Promise<void> {
  const url = new URL(req.url ?? '/', `http://${HOST}`);
  const pathname = url.pathname;

  const guiEntry = GUI_FILES[pathname];
  if (guiEntry) {
    if (req.method !== 'GET') {
      sendJson(res, 404, { error: 'not found' });
      return;
    }
    try {
      const data = await readFile(join(resolveUiDir(), guiEntry.file));
      res.writeHead(200, { 'content-type': guiEntry.contentType });
      res.end(data);
    } catch {
      sendJson(res, 404, { error: 'not found' });
    }
    return;
  }

  if (pathname.startsWith('/api/')) {
    await handleApiRequest(req, res, options, pathname, context, url);
    return;
  }

  if (pathname !== MCP_PATH) {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
    return;
  }

  const link = resolveLink(options);
  if (!link) {
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        jsonrpc: '2.0',
        error: {
          code: -32000,
          message: `Not configured. Open http://127.0.0.1:${options.port}/ to configure your peer secret.`,
        },
        id: null,
      }),
    );
    return;
  }

  // MCP sessions: an `initialize` request starts a stateful session so the
  // client's clientInfo (its harness) is still available on later tool
  // calls. Clients that never initialize (bare tools/call POSTs) keep the
  // previous stateless one-server-per-request behaviour.
  const sessionIdHeader = req.headers['mcp-session-id'];
  const sessionId = Array.isArray(sessionIdHeader) ? sessionIdHeader[0] : sessionIdHeader;

  let parsedBody: unknown;
  if (req.method === 'POST') {
    try {
      parsedBody = await readRawJsonBody(req);
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          error: { code: -32700, message: 'Parse error' },
          id: null,
        }),
      );
      return;
    }
  }

  if (req.method === 'POST' && isInitializeRequest(parsedBody)) {
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sid) => {
        context.mcpTransports.set(sid, transport);
      },
    });
    transport.onclose = () => {
      if (transport.sessionId) context.mcpTransports.delete(transport.sessionId);
    };
    const server = new McpServer({ name: 't3-board-client', version: BOARD_CLIENT_VERSION });
    registerTools(server, link, options, context);
    await server.connect(transport);
    await transport.handleRequest(req, res, parsedBody);
    return;
  }

  if (sessionId) {
    const transport = context.mcpTransports.get(sessionId);
    if (!transport) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          error: { code: -32001, message: 'Session not found' },
          id: null,
        }),
      );
      return;
    }
    await transport.handleRequest(req, res, parsedBody);
    return;
  }

  if (req.method !== 'POST') {
    res.writeHead(405, { 'content-type': 'application/json', allow: 'POST' });
    res.end(
      JSON.stringify({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Method not allowed.' },
        id: null,
      }),
    );
    return;
  }

  // Stateless fallback: one server + transport per request.
  const server = new McpServer({ name: 't3-board-client', version: BOARD_CLIENT_VERSION });
  registerTools(server, link, options, context);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => {
    void transport.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, parsedBody);
}

export async function startMcpServer(options: StartMcpServerOptions): Promise<McpServerHandle> {
  const sseClients = new Set<ServerResponse>();
  const context: ServerContext = {
    sseClients,
    mutedStats: options.mutedStats ?? { dropped: 0 },
    mcpTransports: new Map(),
  };

  const broadcastEvent = (frame: PushFrame): void => {
    const data = `event: ${frame.event}\ndata: ${JSON.stringify(frame.payload ?? null)}\n\n`;
    for (const client of [...sseClients]) {
      try {
        client.write(data);
      } catch {
        sseClients.delete(client);
        try {
          client.end();
        } catch {
          // Already gone.
        }
      }
    }
  };

  const keepaliveTimer = setInterval(() => {
    for (const client of [...sseClients]) {
      try {
        client.write(': keepalive\n\n');
      } catch {
        sseClients.delete(client);
        try {
          client.end();
        } catch {
          // Already gone.
        }
      }
    }
  }, 25_000);
  keepaliveTimer.unref();

  const httpServer = createServer((req, res) => {
    handleRequest(req, res, options, context).catch((err) => {
      console.error('[mcp] request failed', err);
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            error: { code: -32603, message: 'Internal error' },
            id: null,
          }),
        );
      } else {
        res.end();
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error & { code?: string }): void => {
      httpServer.off('listening', onListening);
      clearInterval(keepaliveTimer);
      if (err.code === 'EADDRINUSE') {
        reject(
          new Error(
            `Port ${options.port} is already in use on 127.0.0.1. ` +
              `Is the Coordinate client already running? Pick another port with --port <n> ` +
              `(setup) or BOARD_CLIENT_PORT=<n> in client.env, then restart.`,
          ),
        );
        return;
      }
      reject(err);
    };
    const onListening = (): void => {
      httpServer.off('error', onError);
      resolve();
    };
    httpServer.once('error', onError);
    httpServer.once('listening', onListening);
    httpServer.listen(options.port, HOST);
  });

  return {
    broadcastEvent,
    close: () =>
      new Promise<void>((resolve) => {
        clearInterval(keepaliveTimer);
        for (const client of [...sseClients]) {
          try {
            client.end();
          } catch {
            // Already gone.
          }
        }
        sseClients.clear();
        for (const transport of context.mcpTransports.values()) {
          try {
            void transport.close();
          } catch {
            // Already gone.
          }
        }
        context.mcpTransports.clear();
        httpServer.close(() => resolve());
        httpServer.closeAllConnections();
      }),
  };
}
