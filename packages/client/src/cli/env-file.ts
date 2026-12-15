import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * Merge-preserving writer for ~/.config/t3-board/client.env.
 *
 * Self-contained on purpose (like setup.ts): it does NOT import
 * saveClientEnv from ../config.js, so the setup CLI stays independent
 * of the daemon's config module.
 *
 * Setup owns only four keys: BOARD_SERVER_URL, BOARD_PEER_SECRET,
 * BOARD_CLIENT_PORT and BOARD_PROJECT_ID. Everything else the user put
 * in the file (BOARD_WAKE_CMD, BOARD_NOTIFY, BOARD_MUTED_PEERS,
 * BOARD_WAKE_MAX_PER_HOUR, future keys, comments) is kept verbatim, in
 * place. A missing BOARD_PROJECT_ID means "keep the existing one";
 * passing one updates it.
 */

export interface OwnedClientEnv {
  serverUrl: string;
  peerSecret: string;
  port: number;
  projectId?: string;
}

const HEADER = '# Coordinate client — written by setup. Mode 600. Do not commit.';

/** Keys setup rewrites. BOARD_PROJECT_ID is only rewritten when a value is given. */
const OWNED_KEYS = ['BOARD_SERVER_URL', 'BOARD_PEER_SECRET', 'BOARD_CLIENT_PORT', 'BOARD_PROJECT_ID'] as const;

function ownedLines(owned: OwnedClientEnv): Map<string, string> {
  const lines = new Map<string, string>([
    ['BOARD_SERVER_URL', `BOARD_SERVER_URL=${owned.serverUrl}`],
    ['BOARD_PEER_SECRET', `BOARD_PEER_SECRET=${owned.peerSecret}`],
    ['BOARD_CLIENT_PORT', `BOARD_CLIENT_PORT=${owned.port}`],
  ]);
  if (owned.projectId) lines.set('BOARD_PROJECT_ID', `BOARD_PROJECT_ID=${owned.projectId}`);
  return lines;
}

const KEY_LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=/;

/**
 * Merge the owned keys into existing env text (undefined/blank = fresh file).
 * Non-owned lines are preserved verbatim and in order; the first occurrence
 * of an owned key is rewritten in place and later duplicates are dropped.
 */
export function mergeClientEnv(existingText: string | undefined, owned: OwnedClientEnv): string {
  const lines = ownedLines(owned);
  if (existingText === undefined || existingText.trim() === '') {
    return `${[HEADER, ...lines.values()].join('\n')}\n`;
  }

  const out: string[] = [];
  const seen = new Set<string>();
  for (const line of existingText.split('\n')) {
    const key = KEY_LINE.exec(line)?.[1];
    if (key !== undefined && (OWNED_KEYS as readonly string[]).includes(key)) {
      if (seen.has(key)) continue; // drop duplicate owned keys
      seen.add(key);
      const replacement = lines.get(key);
      // No replacement (project omitted): keep the user's line as-is.
      out.push(replacement ?? line);
    } else {
      out.push(line);
    }
  }
  // Drop trailing blank lines left over from the split; one final \n is added.
  while (out.length > 0 && out[out.length - 1] === '') out.pop();
  for (const key of OWNED_KEYS) {
    const replacement = lines.get(key);
    if (replacement !== undefined && !seen.has(key)) out.push(replacement);
  }
  return `${out.join('\n')}\n`;
}

export interface WriteClientEnvResult {
  /** Timestamped backup written because the content changed, if any. */
  backup?: string;
}

/**
 * Write client.env (dir 700, file 600), merging over any existing content.
 * Backs up the previous file to `<envFile>.bak-<timestamp>` only when the
 * merged content differs.
 */
export function writeClientEnvFile(envFile: string, owned: OwnedClientEnv): WriteClientEnvResult {
  const dir = dirname(envFile);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Directory may pre-exist with different ownership; the file below is
    // still written 600.
  }

  let existingText: string | undefined;
  if (existsSync(envFile)) {
    try {
      existingText = readFileSync(envFile, 'utf8');
    } catch {
      existingText = undefined;
    }
  }
  const nextEnv = mergeClientEnv(existingText, owned);

  let backup: string | undefined;
  if (existingText !== undefined && existingText !== nextEnv) {
    try {
      backup = `${envFile}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      copyFileSync(envFile, backup);
      chmodSync(backup, 0o600);
    } catch {
      backup = undefined; // Best effort: never block setup on the backup.
    }
  }
  writeFileSync(envFile, nextEnv, { encoding: 'utf8', mode: 0o600 });
  chmodSync(envFile, 0o600);
  return backup ? { backup } : {};
}
