import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { HarnessAdapter, WireContext } from './types.js';

const T = 10_000;
const NAME = 't3-board';
/** Plugin template shipped in packages/client/assets (same relative path from src/ and dist/). */
const PLUGIN_ASSET = new URL('../../../assets/opencode/t3-board.js', import.meta.url);
/** Present in every copy of our plugin; tells an upgrade from a foreign file of the same name. */
const PLUGIN_MARK = 't3-board:port';

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const stamp = (): string => new Date().toISOString().replace(/[:.]/g, '-');

async function resolveTarget(file: string): Promise<string> {
  try {
    return await realpath(file); // write through symlinked dotfiles
  } catch {
    return file;
  }
}

async function writeAtomic(target: string, content: string, mode: number): Promise<void> {
  await mkdir(dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${process.pid}`;
  await writeFile(tmp, content, { mode });
  await chmod(tmp, mode);
  await rename(tmp, target);
}

/**
 * Add (or repair the url of) the remote MCP server. OpenCode 2 keeps servers under `mcp.servers`;
 * the older flat `mcp.<name>` form (still accepted and migrated by OpenCode 2) is used otherwise.
 * Returns false when the config shape is unusable.
 */
function mergeMcp(root: Json, url: string): boolean {
  if (root.mcp === undefined) root.mcp = {};
  if (!isObject(root.mcp)) return false;
  const mcp = root.mcp;
  if (mcp.servers !== undefined && !isObject(mcp.servers)) return false;
  const nested = isObject(mcp.servers) ? mcp.servers : undefined;
  const existing = nested?.[NAME] ?? mcp[NAME];
  if (existing === undefined) {
    if (nested) nested[NAME] = { type: 'remote', url };
    else mcp[NAME] = { type: 'remote', url, enabled: true };
    return true;
  }
  if (!isObject(existing)) return false;
  if (existing.type !== 'remote' || existing.url !== url) {
    existing.type = 'remote';
    existing.url = url;
  }
  return true;
}

function mcpSnippet(url: string): string {
  return JSON.stringify({ mcp: { [NAME]: { type: 'remote', url, enabled: true } } }, null, 2);
}

type McpResult = 'created' | 'updated' | 'unchanged' | 'invalid';

async function wireMcp(ctx: WireContext, dir: string): Promise<void> {
  const json = join(dir, 'opencode.json');
  const jsonc = join(dir, 'opencode.jsonc');
  const file = existsSync(json) || !existsSync(jsonc) ? json : jsonc;
  const target = await resolveTarget(file);
  const manual = (why: string): void => {
    ctx.log(`  ! ${file} ${why}; left untouched. Add manually:`);
    for (const line of mcpSnippet(ctx.mcpUrl).split('\n')) ctx.log(`      ${line}`);
  };

  let existing: string | undefined;
  let mode = 0o600;
  try {
    existing = await readFile(target, 'utf8');
    mode = (await stat(target)).mode & 0o777;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  let root: Json = { $schema: 'https://opencode.ai/config.json' };
  if (existing !== undefined && existing.trim() !== '') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(existing);
    } catch {
      return manual('is not plain JSON (comments?)');
    }
    if (!isObject(parsed)) return manual('is not a JSON object');
    root = parsed;
  }

  const before = JSON.stringify(root);
  if (!mergeMcp(root, ctx.mcpUrl)) return manual('has an unexpected "mcp" shape');
  const result: McpResult = existing === undefined ? 'created' : JSON.stringify(root) === before ? 'unchanged' : 'updated';
  if (result === 'unchanged') {
    ctx.log('  ✓ MCP server "t3-board" already registered in OpenCode');
    return;
  }
  let backup: string | undefined;
  if (existing !== undefined && existing.trim() !== '') {
    backup = `${target}.bak-${stamp()}`;
    await copyFile(target, backup);
    await chmod(backup, mode);
  }
  await writeAtomic(target, `${JSON.stringify(root, null, 2)}\n`, mode);
  ctx.log(`  ✓ Registered MCP server "t3-board" in OpenCode (${file})`);
  if (backup) ctx.log(`  ✓ Backup: ${backup}`);
}

async function wirePlugin(ctx: WireContext, dir: string): Promise<void> {
  const template = await readFile(PLUGIN_ASSET, 'utf8');
  const source = template.replace(/^const PORT = \d+;/m, `const PORT = ${ctx.port};`);
  if (source === template && ctx.port !== 4321) throw new Error('plugin template has no port marker');
  const file = join(dir, 'plugins', 't3-board.js');
  const target = await resolveTarget(file);

  let existing: string | undefined;
  try {
    existing = await readFile(target, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (existing === source) {
    ctx.log('  ✓ OpenCode real-time plugin already installed');
    return;
  }
  let backup: string | undefined;
  if (existing !== undefined && !existing.includes(PLUGIN_MARK)) {
    backup = `${target}.bak-${stamp()}`; // a foreign file of the same name; ours is simply upgraded
    await copyFile(target, backup);
  }
  await writeAtomic(target, source, 0o644);
  ctx.log(`  ✓ Installed real-time plugin in OpenCode (${file})`);
  if (backup) ctx.log(`  ✓ Backup: ${backup}`);
}

export const adapter: HarnessAdapter = {
  id: 'opencode',
  name: 'OpenCode',
  async wire(ctx) {
    try {
      const probe = await ctx.run('opencode', ['--version'], T);
      if (probe.status === 'missing' && !existsSync(join(ctx.home, '.opencode', 'bin', 'opencode'))) return;
      const dir = join(ctx.home, '.config', 'opencode');

      try {
        await wireMcp(ctx, dir);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        ctx.log(`  ! Could not register in OpenCode (${reason}). Add manually to ${join(dir, 'opencode.json')}:`);
        for (const line of mcpSnippet(ctx.mcpUrl).split('\n')) ctx.log(`      ${line}`);
      }
      if (ctx.noHooks) return;

      const major = /(\d+)\.\d+/.exec(probe.status === 'ok' ? probe.output : '')?.[1];
      if (major !== undefined && Number(major) < 2) {
        ctx.log('  ! OpenCode real-time plugin needs OpenCode 2.x; MCP only. See docs/harnesses.md.');
        return;
      }
      try {
        await wirePlugin(ctx, dir);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        ctx.log(`  ! Could not install the OpenCode plugin (${reason}). See docs/harnesses.md for manual steps.`);
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      ctx.log(`  ! OpenCode: setup failed (${reason}). See docs/harnesses.md for manual steps.`);
    }
  },
};
