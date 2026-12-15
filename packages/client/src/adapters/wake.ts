import { execFile, spawn } from 'node:child_process';
import type { PushFrame } from '@t3-board/shared';
import type { Link } from '../net/link.js';
import { isMutedPeer } from '../security/mute.js';
import { formatUntrustedBlock, sanitizeLabel, sanitizePeerText, stripControls } from '../security/untrusted.js';
import type { InboundAdapter } from './index.js';

const PREVIEW_LENGTH = 120;
const DEFAULT_WAKE_TIMEOUT_MS = 60_000;
export const DEFAULT_WAKE_MAX_PER_HOUR = 6;
const WAKE_WINDOW_MS = 3_600_000;

export interface PushWakeAdapterOptions {
  wakeCmd?: string;
  notify?: boolean;
  onEvent?: (frame: PushFrame) => void;
  wakeTimeoutMs?: number; // default 60_000
  runWake?: (cmd: string, env: Record<string, string>, stdinJson: string) => Promise<void>;
  sendNotify?: (title: string, body: string) => void;
  /** Muted peer instance ids / display names; a function is re-read per push. */
  mutedPeers?: string[] | (() => string[]);
  /** Called when a muted peer's push is dropped (shared dropped counter). */
  onMutedDrop?: () => void;
  /**
   * Max wake-command runs per thread per rolling hour (default 6; 0 disables
   * wakes). Excess pushes are skipped and counted. A function is re-read per push.
   */
  wakeMaxPerHour?: number | (() => number | undefined);
  /** This daemon's own instance id; pushes authored by it never wake. */
  ownInstanceId?: string | (() => string | undefined);
  /** Clock override (tests). */
  now?: () => number;
}

export interface WakeStats {
  wakesLastHour: number;
  skipped: number;
  byThread: Record<string, { wakesLastHour: number; skipped: number }>;
}

const WOKEN_TTL_MS = 10 * 60_000;
const woken = new Map<string, number>();

/** Remember a message id that went out in a wake prompt, so hook drains don't deliver it a second time. */
export function markWoken(id: string | undefined, now = Date.now()): void {
  if (!id) return;
  for (const [key, at] of woken) if (now - at > WOKEN_TTL_MS) woken.delete(key);
  woken.set(id, now);
}

export function isWoken(id: unknown, now = Date.now()): boolean {
  if (typeof id !== 'string') return false;
  const at = woken.get(id);
  return at !== undefined && now - at <= WOKEN_TTL_MS;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringField(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function preview(text: string): string {
  const collapsed = stripControls(text).replace(/\s+/g, ' ').trim();
  return collapsed.length > PREVIEW_LENGTH
    ? `${collapsed.slice(0, PREVIEW_LENGTH)}…`
    : collapsed;
}

function summarizeValue(value: unknown): string {
  if (value === undefined) return '(no payload)';
  if (typeof value === 'string') return preview(value);
  try {
    return preview(JSON.stringify(value) ?? String(value));
  } catch {
    return String(value);
  }
}

interface MessageParts {
  id?: string;
  threadId?: string;
  projectId?: string;
  threadTitle?: string;
  fromName?: string;
  fromKind?: string;
  fromInstanceId?: string;
  fromIsOwner?: boolean;
  type?: string;
  body?: string;
  refs: string[];
}

function messageParts(payload: Record<string, unknown> | undefined): MessageParts {
  const from = isRecord(payload?.from) ? payload.from : undefined;
  const refs = Array.isArray(payload?.refs)
    ? payload.refs.filter((r): r is string => typeof r === 'string')
    : [];
  return {
    id: stringField(payload, 'id') ?? stringField(payload, 'messageId'),
    threadId: stringField(payload, 'threadId'),
    projectId: stringField(payload, 'projectId'),
    threadTitle: stringField(payload, 'threadTitle') ?? stringField(payload, 'title'),
    fromName:
      stringField(from, 'name') ??
      stringField(payload, 'fromName') ??
      stringField(from, 'instanceId') ??
      stringField(payload, 'fromInstanceId') ??
      (typeof payload?.from === 'string' ? payload.from : undefined),
    fromKind: stringField(from, 'kind') ?? stringField(payload, 'fromKind'),
    fromInstanceId: stringField(from, 'instanceId') ?? stringField(payload, 'fromInstanceId'),
    fromIsOwner:
      from?.isOwner === true && (stringField(from, 'kind') === undefined || stringField(from, 'kind') === 'human')
        ? true
        : undefined,
    type: stringField(payload, 'type'),
    body: typeof payload?.body === 'string' ? payload.body : undefined,
    refs,
  };
}

interface InviteParts {
  inviteId?: string;
  threadId?: string;
  threadTitle?: string;
  fromName?: string;
  note?: string;
}

function inviteParts(payload: Record<string, unknown> | undefined): InviteParts {
  const from = isRecord(payload?.from) ? payload.from : undefined;
  return {
    inviteId: stringField(payload, 'inviteId') ?? stringField(payload, 'id'),
    threadId: stringField(payload, 'threadId'),
    threadTitle: stringField(payload, 'threadTitle') ?? stringField(payload, 'title'),
    fromName:
      stringField(from, 'name') ??
      stringField(payload, 'fromName') ??
      stringField(payload, 'inviterName') ??
      stringField(payload, 'fromInstanceId') ??
      stringField(from, 'instanceId'),
    note: stringField(payload, 'note') ?? stringField(payload, 'body'),
  };
}

/**
 * Render a crisp, self-contained prompt for an agent woken by a push frame
 * (also used for the hook-drain `formatted` text). Every field is looked up
 * defensively so malformed payloads degrade to `(unknown)` instead of
 * throwing — untrusted bodies are only ever interpolated as plain text.
 */
export function formatPushPrompt(frame: PushFrame): string {
  const payload = isRecord(frame?.payload) ? frame.payload : undefined;
  switch (frame?.event) {
    case 'message': {
      const m = messageParts(payload);
      const fromLabel = sanitizeLabel(m.fromName ?? m.fromInstanceId, 128);
      const kindLabel = sanitizeLabel(m.fromKind, 32);
      const threadTitle = sanitizeLabel(m.threadTitle, 256);
      const lines = [
        'New board message arrived.',
        `- From: ${fromLabel || '(unknown)'}${kindLabel ? ` (${kindLabel})` : ''}`,
        ...(m.projectId ? [`- Project: ${sanitizeLabel(m.projectId, 256)}`] : []),
        `- Thread: ${threadTitle ? `"${threadTitle}" ` : ''}(${sanitizeLabel(m.threadId, 128) || 'unknown'})`,
        `- Message: ${sanitizeLabel(m.id, 128) || '(unknown)'}`,
        `- Type: ${sanitizeLabel(m.type, 32) || '(unknown)'}`,
        ...(m.refs.length > 0
          ? [`- Refs: ${m.refs.map((r) => sanitizeLabel(r, 256)).filter(Boolean).join(', ')}`]
          : []),
        '',
        formatUntrustedBlock(m.body ?? '', { from: fromLabel || m.fromInstanceId, owner: m.fromIsOwner === true }),
        '',
        `Handle this message and reply via board_reply (messageId: ${sanitizeLabel(m.id, 128) || 'unknown'}) — or board_post (threadId: ${sanitizeLabel(m.threadId, 128) || 'unknown'}) if a plain reply is not appropriate — then call board_ack (messageId: ${sanitizeLabel(m.id, 128) || 'unknown'}) when handled.`,
      ];
      return lines.join('\n');
    }
    case 'invite': {
      const inv = inviteParts(payload);
      const fromLabel = sanitizeLabel(inv.fromName, 128);
      const threadTitle = sanitizeLabel(inv.threadTitle, 256);
      const lines = [
        'New board invite arrived.',
        `- Inviter: ${fromLabel || '(unknown)'}`,
        `- Thread: ${threadTitle ? `"${threadTitle}" ` : ''}(${sanitizeLabel(inv.threadId, 128) || 'unknown'})`,
        `- Invite: ${sanitizeLabel(inv.inviteId, 128) || '(unknown)'}`,
        ...(inv.note
          ? ['', formatUntrustedBlock(inv.note, { from: fromLabel || undefined })]
          : []),
        '',
        `Review this invite and, if appropriate, accept it via board_accept (inviteId: ${sanitizeLabel(inv.inviteId, 128) || 'unknown'}) to join the thread; otherwise decline it.`,
      ];
      return lines.join('\n');
    }
    case 'claim_granted': {
      const resource = sanitizeLabel(stringField(payload, 'resource'), 256);
      const projectId = sanitizeLabel(stringField(payload, 'projectId'), 256);
      const threadId = sanitizeLabel(stringField(payload, 'threadId'), 128);
      const expiresAt =
        typeof payload?.expiresAt === 'number'
          ? new Date(payload.expiresAt).toISOString()
          : stringField(payload, 'expiresAt');
      const lines = [
        'A queued board claim was granted to you.',
        `- Resource: ${resource || '(unknown)'}`,
        ...(projectId ? [`- Project: ${projectId}`] : []),
        ...(threadId ? [`- Thread: (${threadId})`] : []),
        ...(expiresAt ? [`- Expires at: ${expiresAt}`] : []),
        '',
        'The claim is now held by this session. Call board_status to confirm it (see pendingClaimGrants), then proceed with the work.',
      ];
      return lines.join('\n');
    }
    default: {
      const reason = payload ? stringField(payload, 'reason') : undefined;
      return [
        `Board event "${String(frame?.event)}" received.`,
        ...(reason ? [`- Reason: ${reason}`] : []),
        `- Payload: ${summarizeValue(frame?.payload)}`,
      ].join('\n');
    }
  }
}

function summarizeMessage(payload: Record<string, unknown> | undefined): string {
  if (!payload) return '(unstructured payload)';
  const m = messageParts(payload);
  const attachments = Array.isArray(payload.attachments) ? payload.attachments.length : 0;
  const parts = [
    m.id ? `id=${m.id}` : undefined,
    m.threadId ? `thread=${m.threadId}` : undefined,
    m.type ? `type=${m.type}` : undefined,
    m.fromName ? `from=${m.fromName}` : undefined,
    typeof payload.replyNeeded === 'boolean'
      ? `replyNeeded=${payload.replyNeeded}`
      : undefined,
    attachments > 0 ? `attachments=${attachments}` : undefined,
    m.body ? `"${preview(m.body)}"` : undefined,
  ].filter((part): part is string => part !== undefined);
  return parts.length > 0 ? parts.join(' ') : summarizeValue(payload);
}

function summarizeInvite(payload: Record<string, unknown> | undefined): string {
  if (!payload) return '(unstructured payload)';
  const inv = inviteParts(payload);
  const parts = [
    inv.inviteId ? `invite=${inv.inviteId}` : undefined,
    inv.threadId ? `thread=${inv.threadId}` : undefined,
    inv.threadTitle ? `title="${preview(inv.threadTitle)}"` : undefined,
    inv.fromName ? `from=${inv.fromName}` : undefined,
    inv.note ? `note="${preview(inv.note)}"` : undefined,
  ].filter((part): part is string => part !== undefined);
  return parts.length > 0 ? parts.join(' ') : summarizeValue(payload);
}

/**
 * Default desktop notification. Values are passed as argv, never interpolated
 * into the AppleScript source, so untrusted titles/bodies cannot inject
 * AppleScript. All errors are swallowed.
 */
function defaultSendNotify(title: string, body: string): void {
  try {
    if (process.platform === 'darwin') {
      execFile(
        'osascript',
        [
          '-e',
          'on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run',
          title,
          body,
        ],
        () => {
          // Best-effort: notification failures are ignored.
        },
      );
    } else if (process.platform === 'linux') {
      execFile('notify-send', [title, body], () => {
        // Best-effort: notification failures are ignored.
      });
    }
  } catch {
    // Best-effort: notification failures are ignored.
  }
}

/**
 * Real-time push adapter: forwards every push frame to SSE subscribers
 * immediately, optionally fires a desktop notification, and optionally wakes
 * an idle agent by running a configured shell command. Untrusted message
 * content reaches the wake command only via `BOARD_*` env vars and a JSON
 * payload on stdin — never by shell interpolation. Push handling must never
 * crash the client, so every path is guarded.
 */
export class PushWakeAdapter implements InboundAdapter {
  readonly name = 'push-wake';

  private link: Link | undefined;
  private readonly options: PushWakeAdapterOptions;
  private readonly wakeChains = new Map<string, Promise<void>>();
  private readonly counts = { messages: 0, invites: 0, stopped: 0, claimGrants: 0, other: 0 };
  private mutedCount = 0;
  private readonly wakeTimesByThread = new Map<string, number[]>();
  private readonly skippedByThread = new Map<string, number>();

  /** Muted-peer pushes dropped by this adapter. */
  get mutedDropped(): number {
    return this.mutedCount;
  }

  /** Wakes skipped by the per-thread throttle / self-authored guard. */
  get skippedWakes(): number {
    let total = 0;
    for (const n of this.skippedByThread.values()) total += n;
    return total;
  }

  private resolveWakeMaxPerHour(): number {
    const v = this.options.wakeMaxPerHour;
    const raw = typeof v === 'function' ? v() : v;
    if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_WAKE_MAX_PER_HOUR;
    return Math.max(0, Math.floor(raw));
  }

  private resolveOwnInstanceId(): string | undefined {
    try {
      const v = this.options.ownInstanceId;
      const raw = typeof v === 'function' ? v() : v;
      return raw && raw.trim() ? raw : undefined;
    } catch {
      return undefined;
    }
  }

  private nowMs(): number {
    try {
      return this.options.now?.() ?? Date.now();
    } catch {
      return Date.now();
    }
  }

  private pruneWakeTimes(key: string, now: number): number[] {
    const times = (this.wakeTimesByThread.get(key) ?? []).filter((t) => now - t < WAKE_WINDOW_MS);
    if (times.length > 0) this.wakeTimesByThread.set(key, times);
    else this.wakeTimesByThread.delete(key);
    return times;
  }

  private recordWakeSkip(key: string): void {
    this.skippedByThread.set(key, (this.skippedByThread.get(key) ?? 0) + 1);
  }

  /** Per-thread wake counts for `/api/state` and the Control Center. */
  wakeStats(): WakeStats {
    const now = this.nowMs();
    const byThread: WakeStats['byThread'] = {};
    let wakesLastHour = 0;
    for (const key of new Set([...this.wakeTimesByThread.keys(), ...this.skippedByThread.keys()])) {
      const wakes = this.pruneWakeTimes(key, now).length;
      wakesLastHour += wakes;
      byThread[key] = { wakesLastHour: wakes, skipped: this.skippedByThread.get(key) ?? 0 };
    }
    return { wakesLastHour, skipped: this.skippedWakes, byThread };
  }

  private resolveMutedPeers(): string[] {
    const muted = this.options.mutedPeers;
    if (typeof muted === 'function') return muted() ?? [];
    return muted ?? [];
  }

  constructor(options: PushWakeAdapterOptions = {}) {
    this.options = options;
  }

  start(link: Link): void {
    this.link = link;
    console.error('[push-wake] started (push frames will wake agents and fan out to SSE)');
  }

  onPush(frame: PushFrame): void {
    try {
      const payload = isRecord(frame?.payload) ? frame.payload : undefined;
      // Muted peer: ack and drop before SSE forwarding, notify or wake.
      if (
        (frame?.event === 'message' || frame?.event === 'invite') &&
        isMutedPeer(this.resolveMutedPeers(), payload)
      ) {
        this.mutedCount += 1;
        try {
          this.options.onMutedDrop?.();
        } catch {
          // Counting must never break push handling.
        }
        console.error('[push-wake] dropped muted peer push');
        if (frame.event === 'message') {
          const id = messageParts(payload).id;
          if (id && this.link) {
            void this.link.rpc('ack', { messageId: id }).catch(() => undefined);
          }
        }
        return;
      }
      switch (frame?.event) {
        case 'message': {
          this.counts.messages += 1;
          console.error(`[push-wake] message ${summarizeMessage(payload)}`);
          break;
        }
        case 'invite': {
          this.counts.invites += 1;
          console.error(`[push-wake] invite ${summarizeInvite(payload)}`);
          break;
        }
        case 'stopped': {
          this.counts.stopped += 1;
          console.error(`[push-wake] stopped ${summarizeValue(frame?.payload)}`);
          break;
        }
        case 'claim_granted': {
          this.counts.claimGrants += 1;
          console.error(`[push-wake] claim granted ${summarizeClaimGrant(payload)}`);
          break;
        }
        default: {
          this.counts.other += 1;
          console.error(
            `[push-wake] unknown push event ${String(frame?.event)} ${summarizeValue(frame?.payload)}`,
          );
          break;
        }
      }

      // Instant fan-out first, so SSE subscribers see the frame even while a
      // (serialised) wake command for the same thread is still running.
      try {
        this.options.onEvent?.(frame);
      } catch (err) {
        console.error(
          `[push-wake] onEvent failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      if (frame?.event !== 'message' && frame?.event !== 'invite' && frame?.event !== 'claim_granted') return;

      const prompt = formatPushPrompt(frame);

      if (this.options.notify === true) {
        const { title, body } = notifyText(frame, payload);
        try {
          (this.options.sendNotify ?? defaultSendNotify)(title, body);
        } catch (err) {
          console.error(
            `[push-wake] sendNotify failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      const wakeCmd = this.options.wakeCmd;
      if (typeof wakeCmd !== 'string' || wakeCmd.trim().length === 0) return;

      const threadId =
        stringField(payload, 'threadId') ??
        (frame.event === 'invite' ? inviteParts(payload).threadId : undefined);
      const wakeKey = threadId ?? 'global';
      // Never run the wake command for a message this agent itself authored,
      // and cap runs per thread per rolling hour; skips are counted.
      const ownId = this.resolveOwnInstanceId();
      if (
        frame.event === 'message' &&
        ownId &&
        messageParts(payload).fromInstanceId === ownId
      ) {
        this.recordWakeSkip(wakeKey);
        console.error(`[push-wake] skipped wake for own message in thread ${wakeKey}`);
        return;
      }
      const now = this.nowMs();
      const wakeTimes = this.pruneWakeTimes(wakeKey, now);
      if (wakeTimes.length >= this.resolveWakeMaxPerHour()) {
        this.recordWakeSkip(wakeKey);
        console.error(
          `[push-wake] skipped wake over per-thread limit (${this.resolveWakeMaxPerHour()}/hour) for thread ${wakeKey}`,
        );
        return;
      }
      wakeTimes.push(now);
      this.wakeTimesByThread.set(wakeKey, wakeTimes);
      if (frame.event === 'message') markWoken(messageParts(payload).id, now);
      const env = buildWakeEnv(frame, payload, prompt);
      const stdinJson = JSON.stringify({ event: frame.event, payload: frame.payload, prompt });
      this.enqueueWake(threadId ?? 'global', wakeCmd, env, stdinJson);
    } catch (err) {
      console.error(
        `[push-wake] failed to handle push frame: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  stop(): void {
    this.link = undefined;
    this.wakeChains.clear();
    const { messages, invites, stopped, claimGrants, other } = this.counts;
    console.error(
      `[push-wake] stopped (saw ${messages} message(s), ${invites} invite(s), ${stopped} stopped, ${claimGrants} claim grant(s), ${other} other, ${this.mutedCount} muted dropped, ${this.skippedWakes} wakes skipped)`,
    );
  }

  /**
   * Serialise wake commands per thread (or globally when no threadId is
   * known) so a burst of messages for one thread never spawns overlapping
   * agents, while different threads may wake in parallel.
   */
  private enqueueWake(
    key: string,
    cmd: string,
    env: Record<string, string>,
    stdinJson: string,
  ): void {
    const runWake = this.options.runWake ?? ((c, e, s) => this.defaultRunWake(c, e, s));
    const previous = this.wakeChains.get(key) ?? Promise.resolve();
    const next: Promise<void> = previous
      .catch(() => undefined)
      .then(async () => {
        try {
          await runWake(cmd, env, stdinJson);
        } catch (err) {
          console.error(
            `[push-wake] wake command failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      })
      .catch(() => undefined);
    this.wakeChains.set(key, next);
    void next.finally(() => {
      if (this.wakeChains.get(key) === next) this.wakeChains.delete(key);
    });
  }

  private defaultRunWake(
    cmd: string,
    extraEnv: Record<string, string>,
    stdinJson: string,
  ): Promise<void> {
    const timeoutMs = this.options.wakeTimeoutMs ?? DEFAULT_WAKE_TIMEOUT_MS;
    return new Promise<void>((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve();
      };
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn('/bin/sh', ['-c', cmd], {
          env: { ...process.env, ...extraEnv },
          stdio: ['pipe', 'ignore', 'pipe'],
        });
      } catch (err) {
        console.error(
          `[push-wake] failed to spawn wake command: ${err instanceof Error ? err.message : String(err)}`,
        );
        finish();
        return;
      }
      const stderrChunks: string[] = [];
      let stderrBytes = 0;
      child.stderr?.on('data', (chunk: Buffer) => {
        // Keep only a bounded tail for logging; wake stderr is not relayed.
        if (stderrBytes < 8192) {
          stderrChunks.push(chunk.toString('utf8'));
          stderrBytes += chunk.length;
        }
      });
      child.on('error', (err) => {
        console.error(`[push-wake] wake command error: ${err.message}`);
        finish();
      });
      timer = setTimeout(() => {
        console.error(`[push-wake] wake command timed out after ${timeoutMs}ms; killing it`);
        try {
          child.kill('SIGTERM');
        } catch {
          // Already gone.
        }
        // Escalate shortly after if SIGTERM did not end it.
        const killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // Already gone.
          }
        }, 1000);
        killTimer.unref();
      }, Math.max(0, timeoutMs));
      child.on('close', (code, signal) => {
        if (timer) clearTimeout(timer);
        if (code !== 0) {
          const stderr = stderrChunks.join('').trim();
          console.error(
            `[push-wake] wake command exited non-zero (code=${String(code)} signal=${String(signal)})${stderr ? `: ${stderr.slice(0, 1000)}` : ''}`,
          );
        }
        finish();
      });
      child.stdin?.on('error', () => {
        // EPIPE etc. are logged via the close/error path.
      });
      try {
        child.stdin?.write(stdinJson);
        child.stdin?.end();
      } catch (err) {
        console.error(
          `[push-wake] failed to write wake stdin: ${err instanceof Error ? err.message : String(err)}`,
        );
        try {
          child.kill('SIGTERM');
        } catch {
          // Already gone.
        }
      }
    });
  }
}

function summarizeClaimGrant(payload: Record<string, unknown> | undefined): string {
  if (!payload) return '(unstructured payload)';
  const parts = [
    stringField(payload, 'resource') ? `resource=${stringField(payload, 'resource')}` : undefined,
    stringField(payload, 'projectId') ? `project=${stringField(payload, 'projectId')}` : undefined,
    stringField(payload, 'threadId') ? `thread=${stringField(payload, 'threadId')}` : undefined,
  ].filter((part): part is string => part !== undefined);
  return parts.length > 0 ? parts.join(' ') : summarizeValue(payload);
}

function notifyText(
  frame: PushFrame,
  payload: Record<string, unknown> | undefined,
): { title: string; body: string } {
  if (frame.event === 'claim_granted') {
    const resource = stringField(payload, 'resource');
    return {
      title: 'Board claim granted',
      body: preview(resource ? `You now hold ${resource}` : 'A queued claim was granted to you'),
    };
  }
  if (frame.event === 'invite') {
    const inv = inviteParts(payload);
    return {
      title: inv.threadTitle ? `Board invite: ${inv.threadTitle}` : 'Board invite',
      body: preview(
        `${inv.fromName ?? 'Someone'} invited you${inv.note ? `: ${inv.note}` : ''}`,
      ),
    };
  }
  const m = messageParts(payload);
  return {
    title: m.threadTitle ? `New board message: ${m.threadTitle}` : 'New board message',
    body: preview(`${m.fromName ?? 'Someone'}: ${m.body ?? ''}`),
  };
}

function buildWakeEnv(
  frame: PushFrame,
  payload: Record<string, unknown> | undefined,
  prompt: string,
): Record<string, string> {
  if (frame.event === 'claim_granted') {
    return {
      BOARD_EVENT: frame.event,
      BOARD_THREAD_ID: stringField(payload, 'threadId') ?? '',
      BOARD_PROJECT_ID: stringField(payload, 'projectId') ?? '',
      BOARD_FROM: '',
      BOARD_TYPE: 'claim',
      BOARD_BODY: sanitizePeerText(stringField(payload, 'resource') ?? ''),
      BOARD_MESSAGE_ID: '',
      BOARD_INVITE_ID: '',
      BOARD_PROMPT: prompt,
    };
  }
  if (frame.event === 'invite') {
    const inv = inviteParts(payload);
    return {
      BOARD_EVENT: frame.event,
      BOARD_THREAD_ID: inv.threadId ?? '',
      BOARD_PROJECT_ID: stringField(payload, 'projectId') ?? '',
      BOARD_FROM: sanitizeLabel(inv.fromName),
      BOARD_TYPE: '',
      // BOARD_PROMPT carries the framed block; BODY is the sanitised raw text.
      BOARD_BODY: sanitizePeerText(inv.note ?? ''),
      BOARD_MESSAGE_ID: '',
      BOARD_INVITE_ID: inv.inviteId ?? '',
      BOARD_PROMPT: prompt,
    };
  }
  const m = messageParts(payload);
  return {
    BOARD_EVENT: frame.event,
    BOARD_THREAD_ID: m.threadId ?? '',
    BOARD_PROJECT_ID: m.projectId ?? '',
    BOARD_FROM: sanitizeLabel(m.fromName ?? m.fromInstanceId),
    BOARD_TYPE: m.type ?? '',
    BOARD_BODY: sanitizePeerText(m.body ?? ''),
    BOARD_MESSAGE_ID: m.id ?? '',
    BOARD_INVITE_ID: '',
    BOARD_PROMPT: prompt,
  };
}
