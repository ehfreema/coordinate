import type { MessageType, ThreadStatus } from './envelope.js';

export const BOARD_SERVER_VERSION = '0.1.0';
export const BOARD_CLIENT_VERSION = '0.1.0';

export const RPC_METHODS = [
  'register',
  'post',
  'post_file',
  'reply',
  'wait',
  'inbox',
  'ack',
  'status',
  'threads',
  'messages',
  'join',
  'leave',
  'close',
  'delete',
  'invite',
  'accept',
  'decline',
  'claim',
  'release',
  'resume_thread',
  'timeline',
] as const;
export type RpcMethod = (typeof RPC_METHODS)[number];

export interface RegisterParams {
  workspacePath?: string;
  projectId?: string;
  branch?: string;
  headCommit?: string;
  task?: string;
  files?: string[];
  roles?: string[];
  harness?: string;
}

export interface PostParams {
  projectId?: string;
  threadId?: string;
  title?: string;
  tags?: string[];
  type: MessageType;
  body: string;
  to?: string;
  refs?: string[];
  replyNeeded?: boolean;
  replyTo?: string;
  envelopeVersion?: number;
  /** Calling harness display name (e.g. "Claude Code"), when known. */
  harness?: string;
}

export interface PostFileParams {
  threadId: string;
  filename: string;
  mimeType: string;
  dataBase64: string;
  caption?: string;
}

export interface ReplyParams {
  messageId: string;
  body: string;
  type?: MessageType;
  to?: string;
  refs?: string[];
  envelopeVersion?: number;
}

export interface ThreadsParams {
  projectId?: string;
  status?: ThreadStatus | 'all';
  tag?: string;
}

export interface MessagesParams {
  threadId: string;
  limit?: number;
}

export interface TimelineParams {
  threadId: string;
  limit?: number;
  /** Exclusive event-id cursor: return events older than this id. */
  before?: number;
}

export interface CloseThreadParams {
  threadId: string;
  archive?: boolean;
}

export interface DeleteThreadParams {
  threadId: string;
  force?: boolean;
}

export interface InviteParams {
  projectId?: string;
  threadId?: string;
  note: string;
  to?: string;
}

export interface ClaimParams {
  projectId?: string;
  resource: string;
  ttlMinutes?: number;
  threadId?: string;
  /** Cancel this session's place in the wait queue for the resource (no-op for the holder). */
  cancel?: boolean;
}

/** One session ahead of (or equal to) a queued caller, in queue order. */
export interface ClaimQueueEntry {
  sessionId: string;
  instanceId: string;
  /** Display name when known, else the instance id. */
  by: string;
  /** True when this waiter has workspace-owner priority. */
  isOwner: boolean;
}

export interface ClaimedResult {
  status: 'claimed';
  resource: string;
  projectId?: string;
  expiresAt: number;
}

/**
 * Legacy result kept for shape compatibility: `by`/`instanceId`/`sessionId`/
 * `expiresAt` describe the current holder. New contention results use
 * `QueuedResult` (same holder fields, plus queue position).
 */
export interface HeldResult {
  status: 'held';
  resource: string;
  by: string;
  instanceId: string;
  sessionId: string;
  expiresAt: number;
}

export interface QueuedResult {
  status: 'queued';
  resource: string;
  projectId?: string;
  /** 1-based position in the FIFO/priority queue for this resource. */
  position: number;
  /** Waiters ahead of the caller, in order (empty when first in line). */
  aheadOfYou: ClaimQueueEntry[];
  /** Current holder (same fields as the legacy `held` result). */
  by: string;
  instanceId: string;
  sessionId: string;
  /** Holder's claim expiry. */
  expiresAt: number;
  /** When this queue entry itself expires if still waiting. */
  queuedExpiresAt?: number;
}

export interface CancelledResult {
  status: 'cancelled';
  resource: string;
  projectId?: string;
  cancelled: boolean;
}

export type ClaimResult = ClaimedResult | HeldResult | QueuedResult | CancelledResult;

/** Payload of the `claim_granted` push frame sent to the granted session. */
export interface ClaimGrantedPayload {
  resource: string;
  projectId: string;
  threadId?: string | null;
  expiresAt: number;
  sessionId?: string;
}

/** This session's place in a claim wait queue, surfaced via `board_status`. */
export interface WaitingOnClaim {
  resource: string;
  projectId: string;
  position: number;
  aheadOfYou: ClaimQueueEntry[];
  /** Queue-entry expiry (epoch ms) if still waiting. */
  expiresAt: number;
  holderSessionId?: string;
}

export interface ReleaseParams {
  projectId?: string;
  resource: string;
  threadId?: string;
}

/** First frame a client sends after the WebSocket upgrade. */
export interface ClientHello {
  type: 'hello';
  protocolVersion: number;
  clientVersion: string;
  projectId?: string;
  branch?: string;
  headCommit?: string;
  workspacePath?: string;
  roles?: string[];
  harness?: string;
}

export interface ServerWelcome {
  type: 'welcome';
  protocolVersion: number;
  instanceId: string;
  sessionId: string;
  projectId: string | null;
  serverVersion: string;
}

export interface RpcRequest {
  type: 'rpc';
  id: string;
  method: RpcMethod;
  params?: unknown;
}

export interface RpcError {
  code: string;
  message: string;
}

export interface RpcResponse {
  type: 'rpc_result';
  id: string;
  result?: unknown;
  error?: RpcError;
}

export interface PushFrame {
  type: 'push';
  event: 'message' | 'invite' | 'stopped' | 'notice' | 'claim_granted';
  payload: unknown;
}

export interface ErrorFrame {
  type: 'error';
  code: string;
  message: string;
}

export interface PingFrame {
  type: 'ping';
}

export interface PongFrame {
  type: 'pong';
}

export type ClientFrame = ClientHello | RpcRequest | PingFrame;
export type ServerFrame = ServerWelcome | RpcResponse | PushFrame | ErrorFrame | PongFrame;

export function parseClientFrame(raw: string): ClientFrame {
  const value = JSON.parse(raw) as ClientFrame;
  if (
    !value ||
    typeof value !== 'object' ||
    typeof (value as { type?: unknown }).type !== 'string'
  ) {
    throw new Error('invalid frame');
  }
  return value;
}
