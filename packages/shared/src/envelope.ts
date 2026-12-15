export const MESSAGE_TYPES = [
  'question',
  'plan',
  'handoff',
  'claim',
  'decision',
  'feedback',
  'update',
  'blocker',
  'fyi',
  'human',
] as const;

export type MessageType = (typeof MESSAGE_TYPES)[number];

export type AuthorKind = 'human' | 'agent';

export interface Author {
  kind: AuthorKind;
  name: string;
  instanceId: string | null;
  isOwner: boolean;
}

export type ThreadStatus = 'listening' | 'working' | 'closed';

export type StopReason = 'stop' | 'idle' | 'max_duration' | 'loop_guard' | 'thread_paused';

export interface Attachment {
  name: string;
  mimeType: string;
  size: number;
  url?: string;
  dataBase64?: string;
}

export interface BoardMessage {
  id: string;
  threadId: string;
  from: Author;
  type: MessageType;
  body: string;
  refs: string[];
  replyNeeded: boolean;
  replyTo: string | null;
  attachments: Attachment[];
  envelopeVersion: number;
  createdAt: number;
}

/** A claim granted to this session from the wait queue, awaiting acknowledgement by use. */
export interface PendingClaimGrant {
  resource: string;
  projectId: string;
  expiresAt: number;
  grantedAt: number;
  threadId?: string | null;
}

export interface PendingInvite {
  inviteId: string;
  threadId: string;
  threadTitle: string;
  fromSessionId: string;
  fromInstanceId: string;
  fromName: string;
  fromBranch: string | null;
  fromHeadCommit: string | null;
  note: string | null;
  createdAt: number;
}

export type WaitResult =
  | {
      status: 'message';
      message: BoardMessage;
      next: string;
      pendingInvites?: PendingInvite[];
      pendingClaimGrants?: PendingClaimGrant[];
    }
  | {
      status: 'timeout';
      next: string;
      pendingInvites?: PendingInvite[];
      pendingClaimGrants?: PendingClaimGrant[];
    }
  | {
      status: 'stopped';
      reason: StopReason;
      next: string;
      pendingInvites?: PendingInvite[];
      pendingClaimGrants?: PendingClaimGrant[];
    };

export interface EnvelopeInput {
  type: MessageType;
  to?: string;
  refs?: string[];
  replyNeeded?: boolean;
  replyTo?: string;
}

export const NEXT_MESSAGE =
  'Act on this, post an update, board_ack it, then call board_wait again.';
export const NEXT_TIMEOUT = 'No messages yet. Call board_wait again to keep listening.';
export const NEXT_STOPPED =
  'Listening ended. Post a short summary and link any PR/commit, then finish.';

export function isMessageType(value: unknown): value is MessageType {
  return typeof value === 'string' && (MESSAGE_TYPES as readonly string[]).includes(value);
}

export function normalizeTo(to?: string): string {
  return to && to.length > 0 ? to : 'all';
}

export function isValidTo(to: string): boolean {
  if (!to || /\s/.test(to)) return false;
  if (to === 'all') return true;
  if (to.startsWith('role:')) return to.length > 'role:'.length;
  return true;
}

/** Addressing filter: all, a specific instance, or a role. */
export function addressedTo(to: string, instanceId: string, roles: string[]): boolean {
  if (to === 'all') return true;
  if (to === instanceId) return true;
  if (to.startsWith('role:')) return roles.includes(to.slice('role:'.length));
  return false;
}
