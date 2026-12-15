import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { installHooks, type HookSpec } from './claude.js';
import type { HarnessAdapter, WireContext } from './types.js';

const T = 10_000;

const SPECS: HookSpec[] = [
  { event: 'PostToolUse', mode: 'codex-post-tool' },
  { event: 'Stop', mode: 'codex-stop' },
];

async function wireHooks(ctx: WireContext): Promise<void> {
  const file = join(ctx.home, '.codex', 'hooks.json');
  try {
    let toml = '';
    try {
      toml = await readFile(join(ctx.home, '.codex', 'config.toml'), 'utf8');
    } catch {
      // no config.toml: nothing inline
    }
    if (toml.includes('hook.js')) {
      ctx.log('  ✓ Codex hooks already defined in config.toml; skipped hooks.json');
      return;
    }
    const result = await installHooks(ctx, file, SPECS);
    switch (result.status) {
      case 'invalid':
        ctx.log(`  ! ${file} is not a mergeable JSON object; left untouched. Add manually:`);
        for (const line of (result.snippet ?? '').split('\n')) ctx.log(`      ${line}`);
        return;
      case 'unchanged':
        ctx.log('  ✓ Codex real-time hooks already installed');
        return;
      default:
        ctx.log(`  ✓ Installed real-time hooks in Codex (${file})`);
        if (result.backup) ctx.log(`  ✓ Backup: ${result.backup}`);
        ctx.log('  ! Codex: open /hooks (or Settings → Hooks in the desktop app) and trust the new hooks.');
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    ctx.log(`  ! Could not install Codex hooks (${reason}). See docs/harnesses.md for manual steps.`);
  }
}

export const adapter: HarnessAdapter = {
  id: 'codex',
  name: 'Codex',
  async wire(ctx: WireContext) {
    const manual = `codex mcp add t3-board --url ${ctx.mcpUrl}`;
    const probe = await ctx.run('codex', ['--version'], T);
    if (probe.status === 'missing') return;
    if (probe.status === 'failed') {
      ctx.log(`  ! Codex: could not run "codex --version". Register manually: ${manual}`);
      return;
    }
    const added = await ctx.run('codex', ['mcp', 'add', 't3-board', '--url', ctx.mcpUrl], T);
    if (added.status === 'ok' || /already (exists|registered|configured)/i.test(added.output)) {
      ctx.log('  ✓ Registered MCP server "t3-board" in Codex');
    } else {
      ctx.log(`  ! Could not register in Codex. Run manually: ${manual}`);
    }
    if (!ctx.noHooks) await wireHooks(ctx);
  },
};
