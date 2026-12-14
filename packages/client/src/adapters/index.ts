import type { PushFrame } from '@t3-board/shared';
import type { Link } from '../net/link.js';

export interface InboundAdapter {
  readonly name: string;
  start(link: Link): void;
  onPush(frame: PushFrame): void;
  stop(): void;
}

export { McpPollAdapter } from './mcp-poll.js';
export { PushWakeAdapter, formatPushPrompt, type PushWakeAdapterOptions } from './wake.js';
