import { chmod, copyFile, mkdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { HarnessAdapter, WireContext } from './types.js';

const T = 10_000;

export interface HookSpec {
  event: 'PostToolUse' | 'Stop';
  /** Value of `--mode` passed to hook.js. */
  mode: string;
  /** Tool matcher; omitted when undefined. */
  matcher?: string;
}

export type HookInstallStatus = 'created' | 'updated' | 'unchanged' | 'invalid';

export interface HookInstallResult {
  status: HookInstallStatus;
  /** Backup file written (only when an existing file changed). */
  backup?: string;
  /** Manual snippet to print when the file could not be merged. */
  snippet?: string;
}

/** Quote one shell word only when needed (POSIX single quotes, cmd-style double quotes on Windows). */
export function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_\/.:@%+=,-]+$/.test(value)) return value;
  if (process.platform === 'win32') return `"${value.replace(/"/g, '""')}"`;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** hook.js's own default port; harnesses don't pass BOARD_CLIENT_PORT to hooks, so any other port is baked in. */
const DEFAULT_HOOK_PORT = 4321;

export function hookCommand(ctx: WireContext, mode: string): string {
  const port = ctx.port === DEFAULT_HOOK_PORT ? '' : ` --port ${ctx.port}`;
  return `${shellQuote(ctx.nodeBin)} ${shellQuote(ctx.hookScript)} --mode ${mode}${port}`;
}

/** Matches a Coordinate hook command regardless of node/checkout path; captures the mode. */
const OURS = /cli[\\/]hook\.js['"]?\s+--mode[=\s]+['"]?([\w-]+)/;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Merge specs into a parsed config in place. Returns false when the shape is unusable. */
function mergeSpecs(root: Record<string, unknown>, ctx: WireContext, specs: HookSpec[]): boolean {
  if (root.hooks === undefined) root.hooks = {};
  if (!isObject(root.hooks)) return false;
  const hooks = root.hooks;
  for (const spec of specs) {
    if (hooks[spec.event] === undefined) hooks[spec.event] = [];
    const groups = hooks[spec.event];
    if (!Array.isArray(groups)) return false;
    const command = hookCommand(ctx, spec.mode);
    let found = false;
    for (const group of groups) {
      if (!isObject(group) || !Array.isArray(group.hooks)) continue;
      group.hooks = group.hooks.filter((handler: unknown) => {
        if (!isObject(handler) || typeof handler.command !== 'string') return true;
        const match = OURS.exec(handler.command);
        if (!match || match[1] !== spec.mode) return true;
        if (found) return false; // drop duplicates of our own hook
        found = true;
        if (handler.command !== command) handler.command = command;
        return true;
      });
    }
    if (!found) {
      const group: Record<string, unknown> = {};
      if (spec.matcher !== undefined) group.matcher = spec.matcher;
      group.hooks = [{ type: 'command', command }];
      groups.push(group);
    }
  }
  return true;
}

export function hookSnippet(ctx: WireContext, specs: HookSpec[]): string {
  const hooks: Record<string, unknown[]> = {};
  for (const spec of specs) {
    const group: Record<string, unknown> = {};
    if (spec.matcher !== undefined) group.matcher = spec.matcher;
    group.hooks = [{ type: 'command', command: hookCommand(ctx, spec.mode) }];
    (hooks[spec.event] ??= []).push(group);
  }
  return JSON.stringify({ hooks }, null, 2);
}

/**
 * Merge Coordinate hooks into a JSON hooks config (Claude settings.json / Codex hooks.json).
 * Never touches a file that does not parse; backs up an existing file before changing it.
 */
export async function installHooks(ctx: WireContext, file: string, specs: HookSpec[]): Promise<HookInstallResult> {
  const snippet = hookSnippet(ctx, specs);
  let target = file;
  let existing: string | undefined;
  let mode = 0o600;
  try {
    target = await realpath(file); // write through symlinked dotfiles
    existing = await readFile(target, 'utf8');
    mode = (await stat(target)).mode & 0o777;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  let root: Record<string, unknown> = {};
  if (existing !== undefined && existing.trim() !== '') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(existing);
    } catch {
      return { status: 'invalid', snippet };
    }
    if (!isObject(parsed)) return { status: 'invalid', snippet };
    root = parsed;
  }

  const before = JSON.stringify(root);
  if (!mergeSpecs(root, ctx, specs)) return { status: 'invalid', snippet };
  if (existing !== undefined && JSON.stringify(root) === before) return { status: 'unchanged' };

  const next = `${JSON.stringify(root, null, 2)}\n`;
  let backup: string | undefined;
  if (existing === undefined) {
    await mkdir(dirname(target), { recursive: true });
  } else if (existing.trim() !== '') {
    backup = `${target}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    await copyFile(target, backup);
    await chmod(backup, mode);
  }
  const tmp = `${target}.tmp-${process.pid}`;
  await writeFile(tmp, next, { mode });
  await chmod(tmp, mode);
  await rename(tmp, target);
  return { status: existing === undefined ? 'created' : 'updated', backup };
}

const SPECS: HookSpec[] = [
  { event: 'PostToolUse', mode: 'claude-post-tool', matcher: '' },
  { event: 'Stop', mode: 'claude-stop' },
];

async function wireHooks(ctx: WireContext): Promise<void> {
  const file = join(ctx.home, '.claude', 'settings.json');
  try {
    const result = await installHooks(ctx, file, SPECS);
    switch (result.status) {
      case 'invalid':
        ctx.log(`  ! ${file} is not a mergeable JSON object; left untouched. Add manually:`);
        for (const line of (result.snippet ?? '').split('\n')) ctx.log(`      ${line}`);
        return;
      case 'unchanged':
        ctx.log('  ✓ Claude Code real-time hooks already installed');
        return;
      default:
        ctx.log(`  ✓ Installed real-time hooks in Claude Code (${file})`);
        if (result.backup) ctx.log(`  ✓ Backup: ${result.backup}`);
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    ctx.log(`  ! Could not install Claude Code hooks (${reason}). See docs/harnesses.md for manual steps.`);
  }
}

export const adapter: HarnessAdapter = {
  id: 'claude',
  name: 'Claude Code',
  async wire(ctx) {
    const manual = `claude mcp add --transport http --scope user t3-board ${ctx.mcpUrl}`;
    const probe = await ctx.run('claude', ['--version'], T);
    if (probe.status === 'missing') return;
    if (probe.status === 'failed') {
      ctx.log(`  ! Claude Code: could not run "claude --version". Register manually: ${manual}`);
      return;
    }
    const added = await ctx.run('claude', ['mcp', 'add', '--transport', 'http', '--scope', 'user', 't3-board', ctx.mcpUrl], T);
    if (added.status === 'ok' || /already (exists|registered|configured)/i.test(added.output)) {
      ctx.log('  ✓ Registered MCP server "t3-board" in Claude Code');
    } else {
      ctx.log(`  ! Could not register in Claude Code. Run manually: ${manual}`);
    }
    if (!ctx.noHooks) await wireHooks(ctx);
  },
};
