import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { config as loadEnv } from 'dotenv';

export interface ClientConfig {
  serverUrl: string;
  peerSecret?: string;
  mcpPort: number;
  projectIdOverride?: string;
  wakeCmd?: string;
  notify: boolean;
  envFile: string;
}

const DEFAULT_SERVER_URL = 'ws://127.0.0.1:4320/link';
const DEFAULT_MCP_PORT = 4321;

export function saveClientEnv(
  envFile: string,
  values: {
    serverUrl: string;
    peerSecret: string;
    mcpPort?: number;
    projectIdOverride?: string;
    wakeCmd?: string;
    notify?: boolean;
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
  if (values.notify) {
    lines.push('BOARD_NOTIFY=1');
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
  const notify =
    process.env.BOARD_NOTIFY === '1' ||
    process.env.BOARD_NOTIFY?.toLowerCase() === 'true';

  return {
    serverUrl,
    peerSecret,
    mcpPort,
    projectIdOverride: projectIdOverride ? projectIdOverride : undefined,
    wakeCmd,
    notify,
    envFile,
  };
}
