import type { PushFrame } from '@t3-board/shared';
import type { Link } from '../net/link.js';
import type { InboundAdapter } from './index.js';

const PREVIEW_LENGTH = 120;

/**
 * Poll-mode inbound adapter: the MCP client normally learns about board
 * activity by calling board_wait/board_inbox, so pushes arriving on the link
 * are only tracked and summarised to stderr. Push handling must never crash
 * the client, so every path is guarded.
 */
export class McpPollAdapter implements InboundAdapter {
  readonly name = 'mcp-poll';

  private link: Link | undefined;
  private readonly counts = { messages: 0, invites: 0, stopped: 0, claimGrants: 0, other: 0 };

  start(link: Link): void {
    this.link = link;
    console.error('[mcp-poll] started (push frames will be summarised on stderr)');
  }

  onPush(frame: PushFrame): void {
    try {
      const payload = isRecord(frame?.payload) ? frame.payload : undefined;
      switch (frame?.event) {
        case 'message': {
          this.counts.messages += 1;
          console.error(`[mcp-poll] message ${summarizeMessage(payload)}`);
          return;
        }
        case 'invite': {
          this.counts.invites += 1;
          console.error(`[mcp-poll] invite ${summarizeInvite(payload)}`);
          return;
        }
        case 'stopped': {
          this.counts.stopped += 1;
          console.error(`[mcp-poll] stopped ${summarizeValue(frame?.payload)}`);
          return;
        }
        case 'claim_granted': {
          this.counts.claimGrants += 1;
          console.error(`[mcp-poll] claim granted ${summarizeClaimGrant(payload)}`);
          return;
        }
        default: {
          this.counts.other += 1;
          console.error(
            `[mcp-poll] unknown push event ${String(frame?.event)} ${summarizeValue(frame?.payload)}`,
          );
          return;
        }
      }
    } catch (err) {
      console.error(
        `[mcp-poll] failed to summarise push frame: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  stop(): void {
    this.link = undefined;
    const { messages, invites, stopped, claimGrants, other } = this.counts;
    console.error(
      `[mcp-poll] stopped (saw ${messages} message(s), ${invites} invite(s), ${stopped} stopped, ${claimGrants} claim grant(s), ${other} other)`,
    );
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringField(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function preview(text: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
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

function summarizeMessage(payload: Record<string, unknown> | undefined): string {
  if (!payload) return '(unstructured payload)';
  const from = isRecord(payload.from) ? payload.from : undefined;
  const author =
    stringField(from, 'name') ?? stringField(from, 'instanceId') ?? stringField(payload, 'from');
  const attachments = Array.isArray(payload.attachments) ? payload.attachments.length : 0;
  const parts = [
    stringField(payload, 'id') ? `id=${stringField(payload, 'id')}` : undefined,
    stringField(payload, 'threadId') ? `thread=${stringField(payload, 'threadId')}` : undefined,
    stringField(payload, 'type') ? `type=${stringField(payload, 'type')}` : undefined,
    author ? `from=${author}` : undefined,
    typeof payload.replyNeeded === 'boolean'
      ? `replyNeeded=${payload.replyNeeded}`
      : undefined,
    attachments > 0 ? `attachments=${attachments}` : undefined,
    typeof payload.body === 'string' && payload.body ? `"${preview(payload.body)}"` : undefined,
  ].filter((part): part is string => part !== undefined);
  return parts.length > 0 ? parts.join(' ') : summarizeValue(payload);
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

function summarizeInvite(payload: Record<string, unknown> | undefined): string {
  if (!payload) return '(unstructured payload)';
  const parts = [
    stringField(payload, 'inviteId') ? `invite=${stringField(payload, 'inviteId')}` : undefined,
    stringField(payload, 'threadId') ? `thread=${stringField(payload, 'threadId')}` : undefined,
    stringField(payload, 'threadTitle')
      ? `title="${preview(stringField(payload, 'threadTitle') ?? '')}"`
      : undefined,
    stringField(payload, 'fromName') ? `from=${stringField(payload, 'fromName')}` : undefined,
    stringField(payload, 'fromBranch')
      ? `branch=${stringField(payload, 'fromBranch')}`
      : undefined,
    stringField(payload, 'note') ? `note="${preview(stringField(payload, 'note') ?? '')}"` : undefined,
  ].filter((part): part is string => part !== undefined);
  return parts.length > 0 ? parts.join(' ') : summarizeValue(payload);
}
