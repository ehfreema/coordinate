#!/usr/bin/env node
import { pathToFileURL } from 'node:url';

/**
 * Zero-dependency hook helper for Claude Code / Codex.
 *
 * Drains pending board messages from the local client daemon
 * (`POST /api/inbox/drain`) and prints them in the shape the calling harness
 * expects. Hooks must never break the agent loop, so this helper is
 * fail-open: any network error, timeout, non-2xx response, or empty inbox
 * exits 0 with no stdout.
 */

export type HookMode = 'claude-post-tool' | 'claude-stop' | 'codex-post-tool' | 'codex-stop' | 'plain';

export function formatHookOutput(mode: HookMode, formatted: string): string {
  switch (mode) {
    // Codex hooks use the same PostToolUse/Stop output contract as Claude Code.
    case 'claude-post-tool':
    case 'codex-post-tool':
      return JSON.stringify({
        hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: formatted },
      });
    case 'claude-stop':
    case 'codex-stop':
      return JSON.stringify({ decision: 'block', reason: formatted });
    case 'plain':
      return formatted;
  }
}

interface HookOptions {
  mode: HookMode;
  port: number;
  noAck: boolean;
}

function isHookMode(value: string): value is HookMode {
  return (
    value === 'claude-post-tool' ||
    value === 'claude-stop' ||
    value === 'codex-post-tool' ||
    value === 'codex-stop' ||
    value === 'plain'
  );
}

function parsePort(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined;
}

function parseArgs(argv: string[]): HookOptions {
  let mode: HookMode = 'plain';
  let port: number | undefined;
  let noAck = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const [flag, inlineValue] = arg.startsWith('--') ? arg.split(/=(.*)/s).slice(0, 2) : [arg, undefined];
    const nextValue = (): string | undefined => {
      if (inlineValue !== undefined) return inlineValue;
      const following = argv[i + 1];
      if (following !== undefined && !following.startsWith('--')) {
        i += 1;
        return following;
      }
      return undefined;
    };
    switch (flag) {
      case '--mode': {
        const value = nextValue();
        if (value && isHookMode(value)) mode = value;
        break;
      }
      case '--port': {
        port = parsePort(nextValue()) ?? port;
        break;
      }
      case '--no-ack': {
        noAck = true;
        break;
      }
      default:
        break;
    }
  }
  const envPort = parsePort(process.env.BOARD_CLIENT_PORT);
  const defaultPort = Number(process.env.BOARD_CLIENT_PORT ?? 4321);
  return {
    mode,
    port: port ?? envPort ?? (Number.isInteger(defaultPort) && defaultPort >= 1 && defaultPort <= 65535 ? defaultPort : 4321),
    noAck,
  };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  try {
    const res = await fetch(`http://127.0.0.1:${options.port}/api/inbox/drain`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ack: !options.noAck }),
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return;
    let data: unknown;
    try {
      data = await res.json();
    } catch {
      return;
    }
    if (typeof data !== 'object' || data === null) return;
    const { count, formatted } = data as { count?: unknown; formatted?: unknown };
    if (typeof count !== 'number' || count <= 0) return;
    if (typeof formatted !== 'string' || formatted.length === 0) return;
    process.stdout.write(`${formatHookOutput(options.mode, formatted)}\n`);
  } catch {
    // Fail-open: hooks must never break the agent loop.
    return;
  }
}

const entryPoint = process.argv[1];
if (entryPoint && import.meta.url === pathToFileURL(entryPoint).href) {
  main()
    .catch(() => {
      // Fail-open: see main().
    })
    .finally(() => {
      process.exitCode = 0;
    });
}
