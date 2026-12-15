import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { HarnessAdapter, WireContext } from './types.js';

/**
 * T3 Code registers MCP servers in ~/.t3/userdata/settings.json under
 * `mcpServers`: { "<name>": { enabled, transport: { type: "http", url,
 * headers: [] } } } — the same shape T3 Code's Settings → MCP servers
 * writes. Setup merges `t3-board` into that object and leaves every
 * other settings key untouched.
 *
 * Silent no-op when T3 Code is not installed (no ~/.t3/userdata dir).
 * Note: if T3 Code is running it may overwrite settings.json on exit,
 * so the entry may need a restart of T3 Code to take effect.
 */

const NAME = 't3-board';

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mcpSnippet(url: string): string {
  return JSON.stringify(
    { mcpServers: { [NAME]: { enabled: true, transport: { type: 'http', url, headers: [] } } } },
    null,
    2,
  );
}

export const adapter: HarnessAdapter = {
  id: 't3-code',
  name: 'T3 Code',
  async wire(ctx: WireContext) {
    const dir = join(ctx.home, '.t3', 'userdata');
    if (!existsSync(dir)) return; // T3 Code not installed on this machine.

    const file = join(dir, 'settings.json');
    const manual = (why: string): void => {
      ctx.log(`  ! ${file} ${why}; left untouched. Add manually:`);
      for (const line of mcpSnippet(ctx.mcpUrl).split('\n')) ctx.log(`      ${line}`);
    };

    try {
      let existing: string | undefined;
      let mode = 0o600;
      try {
        existing = await readFile(file, 'utf8');
        mode = (await stat(file)).mode & 0o777;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }

      let root: Record<string, unknown> = {};
      if (existing !== undefined && existing.trim() !== '') {
        let parsed: unknown;
        try {
          parsed = JSON.parse(existing);
        } catch {
          return manual('is not a mergeable JSON object');
        }
        if (!isObject(parsed)) return manual('is not a mergeable JSON object');
        root = parsed;
      }

      if (root.mcpServers === undefined) root.mcpServers = {};
      if (!isObject(root.mcpServers)) return manual('has an unexpected "mcpServers" shape');

      const prev = root.mcpServers[NAME];
      if (prev !== undefined && !isObject(prev)) return manual('has an unexpected "mcpServers" shape');
      const entry: Record<string, unknown> = { ...(prev ?? {}) };
      if (typeof entry.enabled !== 'boolean') entry.enabled = true;
      const transport: Record<string, unknown> = isObject(entry.transport) ? { ...entry.transport } : {};
      transport.type = 'http';
      transport.url = ctx.mcpUrl;
      if (!Array.isArray(transport.headers)) transport.headers = [];
      entry.transport = transport;
      root.mcpServers[NAME] = entry;

      if (existing !== undefined && JSON.stringify(root) === JSON.stringify(JSON.parse(existing))) {
        ctx.log('  ✓ MCP server "t3-board" already registered in T3 Code');
        return;
      }

      let backup: string | undefined;
      if (existing === undefined) {
        await mkdir(dirname(file), { recursive: true });
      } else if (existing.trim() !== '') {
        backup = `${file}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
        await copyFile(file, backup);
        await chmod(backup, mode);
      }
      const tmp = `${file}.tmp-${process.pid}`;
      await writeFile(tmp, `${JSON.stringify(root, null, 2)}\n`, { mode });
      await chmod(tmp, mode);
      await rename(tmp, file);
      ctx.log(`  ✓ Registered MCP server "t3-board" in T3 Code (${file})`);
      if (backup) ctx.log(`  ✓ Backup: ${backup}`);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      ctx.log(`  ! Could not register in T3 Code (${reason}). Add manually in Settings → MCP servers: ${ctx.mcpUrl}`);
    }
  },
};
