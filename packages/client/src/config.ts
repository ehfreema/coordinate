import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { config as loadEnv } from 'dotenv';
import { normalizeMutedPeers } from './security/mute.js';

export interface ClientConfig {
  serverUrl: string;
  peerSecret?: string;
  mcpPort: number;
  projectIdOverride?: string;
  wakeCmd?: string;
  /** Max `BOARD_WAKE_CMD` runs per thread per hour (0 disables wakes). */
  wakeMaxPerHour: number;
  notify: boolean;
  /** Peer instance ids / display names whose messages are dropped+acked. */
  mutedPeers: string[];
  envFile: string;
}

/**
 * `BOARD_MUTED_PEERS` env encoding: comma-separated, each entry
 * percent-encoded so display names with spaces/commas/quotes round-trip
 * through dotenv. Plain hand-written comma lists (no escapes) parse the same.
 */
export function parseMutedPeersEnv(value: string | undefined): string[] {
  if (!value) return [];
  const decoded = value.split(',').map((part) => {
    try {
      return decodeURIComponent(part.trim());
    } catch {
      return part.trim();
    }
  });
  return normalizeMutedPeers(decoded);
}

export function formatMutedPeersEnv(peers: readonly string[]): string {
  return normalizeMutedPeers(peers)
    .map((peer) => encodeURIComponent(peer))
    .join(',');
}

const DEFAULT_SERVER_URL = 'ws://127.0.0.1:4320/link';
const DEFAULT_MCP_PORT = 4321;
export const DEFAULT_WAKE_MAX_PER_HOUR = 6;

/** Parses/clamps a wake-per-hour value; `undefined` falls back to the default. */
export function parseWakeMaxPerHour(value: unknown): number {
  if (value === undefined || value === null || value === '') return DEFAULT_WAKE_MAX_PER_HOUR;
  const n = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isInteger(n) || n < 0 || n > 1000) {
    throw new Error(`Invalid BOARD_WAKE_MAX_PER_HOUR: ${String(value)} (expected an integer 0-1000; 0 disables wakes)`);
  }
  return n;
}

export function saveClientEnv(
  envFile: string,
  values: {
    serverUrl: string;
    peerSecret: string;
    mcpPort?: number;
    projectIdOverride?: string;
    wakeCmd?: string;
    wakeMaxPerHour?: number;
    notify?: boolean;
    mutedPeers?: string[];
  },
): void {
  mkdirSync(dirname(envFile), { recursive: true, mode: 0o700 });
  const lines = [
    `BOARD_SERVER_URL=${values.serverUrl}`,
    `BOARD_PEER_SECRET=${values.peerSecret}`,
  ];
  if (values.mcpPort !== undefined) {
    lines.push(`BOARD_CLIENT_PORT=${values.mcpPort}`);
  }
  if (values.projectIdOverride) {
    lines.push(`BOARD_PROJECT_ID=${values.projectIdOverride}`);
  }
  if (values.wakeCmd !== undefined) {
    const cleanWakeCmd = values.wakeCmd.replace(/[\r\n]/g, ' ').trim();
    if (cleanWakeCmd) {
      // Single-quote for dotenv when possible so double quotes, $VARS, and # survive verbatim
      // without backslash escaping (dotenv does not unescape \" inside double quotes).
      const formatted = cleanWakeCmd.includes("'") ? cleanWakeCmd : `'${cleanWakeCmd}'`;
      lines.push(`BOARD_WAKE_CMD=${formatted}`);
    }
  }
  if (values.wakeMaxPerHour !== undefined) {
    lines.push(`BOARD_WAKE_MAX_PER_HOUR=${parseWakeMaxPerHour(values.wakeMaxPerHour)}`);
  }
  if (values.notify) {
    lines.push('BOARD_NOTIFY=1');
  }
  if (values.mutedPeers !== undefined) {
    const muted = formatMutedPeersEnv(values.mutedPeers);
    if (muted) lines.push(`BOARD_MUTED_PEERS=${muted}`);
  }
  writeFileSync(envFile, `${lines.join('\n')}\n`, { mode: 0o600 });
  chmodSync(envFile, 0o600);
}

export function loadClientConfig(): ClientConfig {
  const localEnvFile = join(process.cwd(), '.env');
  const envFile =
    process.env.BOARD_ENV_FILE ??
    (existsSync(localEnvFile)
      ? localEnvFile
      : join(homedir(), '.config', 't3-board', 'client.env'));
  if (existsSync(envFile)) loadEnv({ path: envFile });

  const serverUrl = process.env.BOARD_SERVER_URL ?? DEFAULT_SERVER_URL;
  let parsed: URL;
  try {
    parsed = new URL(serverUrl);
  } catch {
    throw new Error(`Invalid BOARD_SERVER_URL: ${serverUrl}`);
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw new Error(`Invalid BOARD_SERVER_URL: ${serverUrl} (expected ws:// or wss://)`);
  }

  const mcpPort = Number(process.env.BOARD_CLIENT_PORT ?? DEFAULT_MCP_PORT);
  if (!Number.isInteger(mcpPort) || mcpPort < 1 || mcpPort > 65535) {
    throw new Error(`Invalid BOARD_CLIENT_PORT: ${process.env.BOARD_CLIENT_PORT} (expected 1-65535)`);
  }

  const projectIdOverride = process.env.BOARD_PROJECT_ID?.trim();
  const peerSecret = process.env.BOARD_PEER_SECRET?.trim() || undefined;
  const wakeCmd = process.env.BOARD_WAKE_CMD?.trim() || undefined;
  const wakeMaxPerHour = parseWakeMaxPerHour(process.env.BOARD_WAKE_MAX_PER_HOUR);
  const notify =
    process.env.BOARD_NOTIFY === '1' ||
    process.env.BOARD_NOTIFY?.toLowerCase() === 'true';
  const mutedPeers = parseMutedPeersEnv(process.env.BOARD_MUTED_PEERS);

  return {
    serverUrl,
    peerSecret,
    mcpPort,
    projectIdOverride: projectIdOverride ? projectIdOverride : undefined,
    wakeCmd,
    wakeMaxPerHour,
    notify,
    mutedPeers,
    envFile,
  };
}
