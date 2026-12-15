import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { HarnessAdapter, WireContext } from './types.js';

const T = 10_000;
const SERVER = 't3-board';
const HOOK_NAME = 't3-board';
// `-p` takes the next argument as its prompt, so it must come last. Headless runs auto-deny MCP calls
// unless allowed; `--settings` scopes the allow-rule to this run and to our server only.
const WAKE = `cd /path/to/repo && agy --continue --settings '{"permissions":{"allow":["mcp(${SERVER}/*)"]}}' -p "$BOARD_PROMPT"`;

/*
 * Antigravity (IDE + `agy` CLI) shares one global config dir, ~/.gemini/config/:
 *   mcp_config.json  MCP servers; remote Streamable HTTP uses `serverUrl` (`httpUrl`/`sseUrl` are unsupported)
 *   hooks.json       hooks; { "<name>": { PreInvocation: [...], Stop: [...] } }. ~/.gemini/antigravity-cli/settings.json is NOT read for hooks.
 * PostToolUse hooks cannot inject text (only overwriteResult), so push uses PreInvocation (injectSteps) and Stop (decision "continue").
 * `--continue` resumes the most recent conversation of the current directory, hence the `cd` in the wake command.
 */

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function quote(value: string): string {
  if (/^[A-Za-z0-9_\/.:@%+=,-]+$/.test(value)) return value;
  if (process.platform === 'win32') return `"${value.replace(/"/g, '""')}"`;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

type Loaded =
  | { kind: 'ok'; root: Record<string, unknown>; target: string; existing: string | undefined; mode: number }
  | { kind: 'invalid' };

/** Read a JSON object config (through symlinks). Missing or blank file is an empty object. */
async function load(file: string): Promise<Loaded> {
  let target = file;
  let existing: string | undefined;
  let mode = 0o600;
  try {
    target = await realpath(file);
    existing = await readFile(target, 'utf8');
    mode = (await stat(target)).mode & 0o777;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (existing === undefined || existing.trim() === '') return { kind: 'ok', root: {}, target, existing, mode };
  let parsed: unknown;
  try {
    parsed = JSON.parse(existing);
  } catch {
    return { kind: 'invalid' };
  }
  return isObject(parsed) ? { kind: 'ok', root: parsed, target, existing, mode } : { kind: 'invalid' };
}

async function backup(target: string, mode: number, text?: string): Promise<string> {
  const path = `${target}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  if (text === undefined) await copyFile(target, path);
  else await writeFile(path, text, { mode });
  await chmod(path, mode);
  return path;
}

/** Write `root` to the loaded file, backing up non-blank prior content. Returns the backup path, if any. */
async function save(loaded: Extract<Loaded, { kind: 'ok' }>): Promise<string | undefined> {
  const { target, existing, mode, root } = loaded;
  let bak: string | undefined;
  if (existing === undefined) await mkdir(dirname(target), { recursive: true });
  else if (existing.trim() !== '') bak = await backup(target, mode);
  const tmp = `${target}.tmp-${process.pid}`;
  await writeFile(tmp, `${JSON.stringify(root, null, 2)}\n`, { mode });
  await chmod(tmp, mode);
  await rename(tmp, target);
  return bak;
}

function logManual(ctx: WireContext, file: string, snippet: string): void {
  ctx.log(`  ! ${file} is not a mergeable JSON object; left untouched. Add manually:`);
  for (const line of snippet.split('\n')) ctx.log(`      ${line}`);
}

// ---------------------------------------------------------------- MCP

function mcpSnippet(ctx: WireContext): string {
  return JSON.stringify({ mcpServers: { [SERVER]: { serverUrl: ctx.mcpUrl, disabled: false } } }, null, 2);
}

function registeredUrl(root: Record<string, unknown>): string | undefined {
  const servers = root.mcpServers;
  const entry = isObject(servers) ? servers[SERVER] : undefined;
  if (!isObject(entry)) return undefined;
  const url = entry.serverUrl ?? entry.url;
  return typeof url === 'string' ? url : undefined;
}

async function mergeMcp(ctx: WireContext, file: string): Promise<void> {
  const loaded = await load(file);
  if (loaded.kind === 'invalid') {
    logManual(ctx, file, mcpSnippet(ctx));
    return;
  }
  const { root } = loaded;
  if (root.mcpServers === undefined) root.mcpServers = {};
  if (!isObject(root.mcpServers)) {
    logManual(ctx, file, mcpSnippet(ctx));
    return;
  }
  const prev = root.mcpServers[SERVER];
  const entry = isObject(prev) ? { ...prev } : {};
  delete entry.url;
  entry.serverUrl = ctx.mcpUrl;
  if (entry.disabled === undefined) entry.disabled = false;
  root.mcpServers[SERVER] = entry;
  const bak = await save(loaded);
  ctx.log(`  ✓ Registered MCP server "${SERVER}" in Antigravity (${file})`);
  if (bak) ctx.log(`  ✓ Backup: ${bak}`);
}

async function wireMcp(ctx: WireContext, file: string, hasCli: boolean): Promise<void> {
  const manual = `agy mcp add --type http ${SERVER} ${ctx.mcpUrl}`;
  try {
    const loaded = await load(file);
    if (loaded.kind === 'invalid') {
      logManual(ctx, file, mcpSnippet(ctx));
      return;
    }
    if (registeredUrl(loaded.root) === ctx.mcpUrl) {
      ctx.log(`  ✓ Antigravity MCP server "${SERVER}" already registered`);
      return;
    }
    if (hasCli) {
      const added = await ctx.run('agy', ['mcp', 'add', '--type', 'http', SERVER, ctx.mcpUrl], T);
      if (added.status === 'ok') {
        ctx.log(`  ✓ Registered MCP server "${SERVER}" in Antigravity`);
        if (loaded.existing !== undefined && loaded.existing.trim() !== '') {
          const after = await readFile(loaded.target, 'utf8').catch(() => loaded.existing);
          if (after !== loaded.existing) ctx.log(`  ✓ Backup: ${await backup(loaded.target, loaded.mode, loaded.existing)}`);
        }
        return;
      }
    }
    await mergeMcp(ctx, file);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    ctx.log(`  ! Could not register in Antigravity (${reason}). Run manually: ${manual}`);
  }
}

// ---------------------------------------------------------------- hooks

/** Path of the Antigravity hook wrapper, resolved from the compiled hook helper (dist/cli/hook.js -> assets/antigravity/hook.mjs). */
export function wrapperPath(ctx: WireContext): string {
  return resolve(dirname(ctx.hookScript), '..', '..', 'assets', 'antigravity', 'hook.mjs');
}

export function hookEntry(ctx: WireContext, wrapper: string): Record<string, unknown> {
  const base = `${quote(ctx.nodeBin)} ${quote(wrapper)}`;
  const port = ctx.port !== 4321 ? ` --port ${ctx.port}` : '';
  const handler = (event: string) => ({ type: 'command', command: `${base} --event ${event}${port}`, timeout: 5 });
  return { enabled: true, PreInvocation: [handler('pre-invocation')], Stop: [handler('stop')] };
}

async function wireHooks(ctx: WireContext, file: string): Promise<void> {
  try {
    const wrapper = wrapperPath(ctx);
    if (!existsSync(wrapper)) {
      ctx.log(`  ! Antigravity hook script not found (${wrapper}); skipped real-time hooks.`);
      return;
    }
    const desired = hookEntry(ctx, wrapper);
    const snippet = JSON.stringify({ [HOOK_NAME]: desired }, null, 2);
    const loaded = await load(file);
    if (loaded.kind === 'invalid') {
      logManual(ctx, file, snippet);
      return;
    }
    const prev = loaded.root[HOOK_NAME];
    if (prev !== undefined && !isObject(prev)) {
      logManual(ctx, file, snippet);
      return;
    }
    const next: Record<string, unknown> = { ...(prev ?? {}), ...desired };
    if (isObject(prev) && typeof prev.enabled === 'boolean') next.enabled = prev.enabled;
    if (isObject(prev) && isDeepStrictEqual(prev, next)) {
      ctx.log('  ✓ Antigravity real-time hooks already installed');
      return;
    }
    loaded.root[HOOK_NAME] = next;
    const bak = await save(loaded);
    ctx.log(`  ✓ Installed real-time hooks in Antigravity (${file})`);
    if (bak) ctx.log(`  ✓ Backup: ${bak}`);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    ctx.log(`  ! Could not install Antigravity hooks (${reason}). See docs/harnesses.md for manual steps.`);
  }
}

// ---------------------------------------------------------------- adapter

export const adapter: HarnessAdapter = {
  id: 'antigravity',
  name: 'Antigravity',
  async wire(ctx) {
    const gemini = join(ctx.home, '.gemini');
    const probe = await ctx.run('agy', ['--version'], T);
    const hasCli = probe.status === 'ok';
    const hasIde = ['antigravity', 'antigravity-cli', 'antigravity-ide'].some((d) => existsSync(join(gemini, d)));
    if (!hasCli && !hasIde) {
      if (probe.status === 'failed') {
        ctx.log(`  ! Antigravity: could not run "agy --version". Register manually: agy mcp add --type http ${SERVER} ${ctx.mcpUrl}`);
      }
      return;
    }
    const config = join(gemini, 'config');
    await wireMcp(ctx, join(config, 'mcp_config.json'), hasCli);
    if (!ctx.noHooks) await wireHooks(ctx, join(config, 'hooks.json'));
    if (hasCli) ctx.log(`  ! Antigravity idle wake needs BOARD_WAKE_CMD=${WAKE} (with your repo path)`);
  },
};
