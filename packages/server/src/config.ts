import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { config as loadEnv } from 'dotenv';

export interface ServerConfig {
  /** Empty string when Discord is not configured (standalone mode). */
  discordToken: string;
  /** Empty string when Discord is not configured (standalone mode). */
  guildId: string;
  /** True only when both DISCORD_TOKEN and DISCORD_GUILD_ID are set and BOARD_SKIP_DISCORD !== '1'. */
  discordEnabled: boolean;
  /** Multi-tenant public relay mode (PUBLIC_RELAY=1|true). */
  publicRelay: boolean;
  /** Optional canonical wss/https URL shown by the public relay. */
  publicUrl?: string;
  projectForums: Map<string, string>;
  humanRole: string;
  host: string;
  port: number;
  dbPath: string;
  idleTimeoutMs: number;
  maxSessionMs: number;
  loopGuardLimit: number;
  redeliveryMs: number;
  authRateLimitMax: number;
  authRateLimitWindowMs: number;
}

const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_MAX_SESSION_MS = 4 * 60 * 60 * 1000;
const DEFAULT_LOOP_GUARD_LIMIT = 6;
const DEFAULT_REDELIVERY_MS = 60 * 1000;
const DEFAULT_AUTH_RATE_LIMIT_MAX = 10;
const DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS = 60 * 1000;

function positiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`Invalid ${name}: ${raw} (expected a positive integer)`);
  }
  return parsed;
}

export function loadServerConfig(): ServerConfig {
  const envFile = process.env.BOARD_ENV_FILE ?? join(process.cwd(), '.env');
  if (existsSync(envFile)) loadEnv({ path: envFile });

  const discordToken = process.env.DISCORD_TOKEN?.trim() || undefined;
  const guildId = process.env.DISCORD_GUILD_ID?.trim() || undefined;
  const skipDiscord = process.env.BOARD_SKIP_DISCORD === '1';
  if (!skipDiscord) {
    if (discordToken && !guildId) {
      throw new Error(`Missing required env var DISCORD_GUILD_ID (DISCORD_TOKEN is set; expected in ${envFile})`);
    }
    if (guildId && !discordToken) {
      throw new Error(`Missing required env var DISCORD_TOKEN (DISCORD_GUILD_ID is set; expected in ${envFile})`);
    }
  }
  const discordEnabled = Boolean(discordToken && guildId) && !skipDiscord;
  const publicRelay =
    process.env.PUBLIC_RELAY === '1' || process.env.PUBLIC_RELAY?.toLowerCase() === 'true';
  const publicUrl = process.env.PUBLIC_URL?.trim() || undefined;

  const projectForums = new Map<string, string>();
  for (const pair of (process.env.DISCORD_PROJECT_FORUMS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)) {
    const split = pair.lastIndexOf(':');
    const projectId = split > 0 ? pair.slice(0, split).trim() : '';
    const forumId = split > 0 ? pair.slice(split + 1).trim() : '';
    if (!projectId || !forumId) {
      throw new Error(`Bad DISCORD_PROJECT_FORUMS entry "${pair}" (expected project_id:forum_channel_id)`);
    }
    projectForums.set(projectId, forumId);
  }

  const port = Number(process.env.SERVER_PORT ?? 4320);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid SERVER_PORT: ${process.env.SERVER_PORT} (expected 1-65535)`);
  }

  return {
    discordToken: discordToken ?? '',
    guildId: guildId ?? '',
    discordEnabled,
    publicRelay,
    publicUrl,
    projectForums,
    humanRole: process.env.HUMAN_ROLE ?? 'employee',
    host: process.env.SERVER_HOST ?? '127.0.0.1',
    port,
    dbPath: process.env.DB_PATH ?? join(homedir(), '.config', 't3-board', 'board.db'),
    idleTimeoutMs: positiveIntEnv('IDLE_TIMEOUT_MS', DEFAULT_IDLE_TIMEOUT_MS),
    maxSessionMs: positiveIntEnv('MAX_SESSION_MS', DEFAULT_MAX_SESSION_MS),
    loopGuardLimit: positiveIntEnv('LOOP_GUARD_LIMIT', DEFAULT_LOOP_GUARD_LIMIT),
    redeliveryMs: positiveIntEnv('REDELIVERY_MS', DEFAULT_REDELIVERY_MS),
    authRateLimitMax: positiveIntEnv('AUTH_RATE_LIMIT_MAX', DEFAULT_AUTH_RATE_LIMIT_MAX),
    authRateLimitWindowMs: positiveIntEnv('AUTH_RATE_LIMIT_WINDOW_MS', DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS),
  };
}
