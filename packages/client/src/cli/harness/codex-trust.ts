import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { join } from 'node:path';

/**
 * Programmatic Codex hook trust, exactly as `/hooks` does it: talk to
 * Codex's own app-server over stdio JSON-RPC.
 *
 *   spawn `codex app-server`
 *   -> request  initialize { clientInfo }
 *   -> notification initialized
 *   -> request  hooks/list { cwds: [<home>] }
 *   -> request  config/batchWrite { edits: [{ keyPath: "hooks.state",
 *        mergeStrategy: "upsert",
 *        value: { <key>: { trusted_hash: <currentHash> } } }],
 *        reloadUserConfig: true }
 *
 * Only hooks whose command exactly matches one of ours are trusted.
 * Everything is fail-soft: any error, timeout or malformed reply means
 * "not trusted" and the caller falls back to telling the user to open
 * `/hooks`. Verified against Codex 0.145, where the trust lands in
 * ~/.codex/config.toml as
 * `[hooks.state."<path>:post_tool_use:0:0"] trusted_hash = "..."`.
 */

export const CODEX_TRUST_TIMEOUT_MS = 10_000;

/** Spawn argv for the app-server; the full command so tests can inject a fake. */
export const DEFAULT_CODEX_APP_SERVER_COMMAND: readonly string[] = ['codex', 'app-server'];

export interface CodexHookEntry {
  key: string;
  currentHash: string;
  command: string;
  trustStatus?: string;
}

export type TrustHooksResult =
  | { status: 'trusted'; trusted: number }
  | { status: 'already-trusted' }
  | { status: 'none-found' }
  | { status: 'failed'; reason: string };

/** `[Y/n]` prompt semantics: empty or y/yes trusts; anything else does not. */
export function isTrustAnswer(answer: string): boolean {
  const normalized = answer.trim().toLowerCase();
  return normalized === '' || normalized === 'y' || normalized === 'yes';
}

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

/**
 * One app-server conversation. `spawnCommand` is the full argv (default
 * `codex app-server`); `env`/`cwd` are passed through to spawn so tests
 * can point CODEX_HOME at a temp dir and never touch the real one.
 */
export function trustCodexHooks(args: {
  home: string;
  ourCommands: ReadonlySet<string>;
  spawnCommand?: readonly string[];
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}): Promise<TrustHooksResult> {
  const timeoutMs = args.timeoutMs ?? CODEX_TRUST_TIMEOUT_MS;
  const command = args.spawnCommand ?? DEFAULT_CODEX_APP_SERVER_COMMAND;
  const binary = command[0];
  if (!binary) return Promise.resolve({ status: 'failed', reason: 'no app-server command' });

  return new Promise<TrustHooksResult>((resolvePromise) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(binary, [...command.slice(1)], {
        stdio: ['pipe', 'pipe', 'ignore'],
        cwd: args.cwd ?? args.home,
        env: args.env ?? process.env,
      });
    } catch (error) {
      resolvePromise({ status: 'failed', reason: errorMessage(error) });
      return;
    }

    let settled = false;
    const pending = new Map<number, PendingRequest>();
    let nextId = 0;

    const finish = (result: TrustHooksResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
        // Already gone.
      }
      resolvePromise(result);
    };
    const timer = setTimeout(
      () => finish({ status: 'failed', reason: `timed out after ${timeoutMs}ms` }),
      timeoutMs,
    );
    timer.unref?.();

    const send = (payload: unknown): void => {
      child.stdin?.write(`${JSON.stringify(payload)}\n`);
    };
    const request = (method: string, params: unknown): Promise<unknown> =>
      new Promise<unknown>((resolveReq, rejectReq) => {
        const id = ++nextId;
        pending.set(id, { resolve: resolveReq, reject: rejectReq });
        send({ jsonrpc: '2.0', id, method, params });
      });

    const lines = createInterface({ input: child.stdout as NodeJS.ReadableStream });
    lines.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let message: unknown;
      try {
        message = JSON.parse(trimmed);
      } catch {
        return; // Not JSON-RPC: ignore banner/noise lines.
      }
      if (!isRecord(message) || typeof message.id !== 'number') return;
      const call = pending.get(message.id);
      if (!call) return;
      pending.delete(message.id);
      if (isRecord(message.error)) {
        call.reject(new Error(errorMessageOf(message.error.message) ?? `${message.error.code ?? 'rpc error'}`));
      } else {
        call.resolve(message.result);
      }
    });
    child.on('error', (error) => finish({ status: 'failed', reason: errorMessage(error) }));
    child.on('close', () => {
      if (!settled) finish({ status: 'failed', reason: 'app-server exited early' });
    });

    void (async () => {
      try {
        await request('initialize', {
          clientInfo: { name: 'coordinate-setup', version: '0.1.0' },
        });
        send({ jsonrpc: '2.0', method: 'initialized', params: {} });
        const listed = await request('hooks/list', { cwds: [args.home] });
        const entries = collectHooks(listed, args.ourCommands);
        const untrusted = entries.filter((hook) => hook.trustStatus !== 'trusted');
        if (entries.length === 0) {
          finish({ status: 'none-found' });
          return;
        }
        if (untrusted.length === 0) {
          finish({ status: 'already-trusted' });
          return;
        }
        const value: Record<string, { trusted_hash: string }> = {};
        for (const hook of untrusted) value[hook.key] = { trusted_hash: hook.currentHash };
        await request('config/batchWrite', {
          edits: [{ keyPath: 'hooks.state', mergeStrategy: 'upsert', value }],
          reloadUserConfig: true,
        });
        finish({ status: 'trusted', trusted: untrusted.length });
      } catch (error) {
        finish({ status: 'failed', reason: errorMessage(error) });
      }
    })();
  });
}

/**
 * Extract our hooks from a hooks/list result: data[].hooks[] (Codex
 * 0.145) — older shapes used entries[] — with {key, currentHash,
 * command}. Only exact command matches to ours count.
 */
export function collectHooks(result: unknown, ourCommands: ReadonlySet<string>): CodexHookEntry[] {
  const hooks: CodexHookEntry[] = [];
  if (!isRecord(result)) return hooks;
  const list = Array.isArray(result.data) ? result.data : result.entries;
  if (!Array.isArray(list)) return hooks;
  for (const entry of list) {
    if (!isRecord(entry) || !Array.isArray(entry.hooks)) continue;
    for (const hook of entry.hooks) {
      if (!isRecord(hook)) continue;
      const { key, currentHash, command } = hook;
      if (typeof key !== 'string' || !key) continue;
      if (typeof currentHash !== 'string' || !currentHash) continue;
      if (typeof command !== 'string' || !ourCommands.has(command)) continue;
      hooks.push({
        key,
        currentHash,
        command,
        trustStatus: typeof hook.trustStatus === 'string' ? hook.trustStatus : undefined,
      });
    }
  }
  return hooks;
}

/**
 * Env for the app-server child: CODEX_HOME pinned to the same .codex dir
 * the adapter wrote hooks.json into, so a tmp home in tests can never
 * touch the user's real Codex config.
 */
export function codexTrustEnv(home: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...base, CODEX_HOME: join(home, '.codex') };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorMessageOf(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}
