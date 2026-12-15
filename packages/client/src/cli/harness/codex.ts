import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { hookCommand, installHooks, type HookSpec } from './claude.js';
import { codexTrustEnv, trustCodexHooks } from './codex-trust.js';
import type { HarnessAdapter, WireContext } from './types.js';

const T = 10_000;

const SPECS: HookSpec[] = [
  { event: 'PostToolUse', mode: 'codex-post-tool' },
  { event: 'Stop', mode: 'codex-stop' },
];

const HOOKS_INSTRUCTION = 'Codex: open /hooks (or Settings → Hooks in the desktop app) and trust the new hooks.';

/**
 * Trust our Codex hooks through Codex's app-server, only with consent:
 * the --trust-codex-hooks flag, or an interactive prompt when setup has
 * one. Without consent (or when trust fails) the user keeps the /hooks
 * instruction. Fail-soft: never throws.
 */
async function maybeTrustHooks(ctx: WireContext): Promise<void> {
  let consent: boolean;
  if (ctx.trustCodexHooks) {
    consent = true;
  } else if (ctx.promptTrustCodexHooks) {
    try {
      consent = await ctx.promptTrustCodexHooks();
    } catch {
      consent = false;
    }
  } else {
    ctx.log(`  ! ${HOOKS_INSTRUCTION}`);
    return;
  }
  if (!consent) {
    ctx.log(`  ! ${HOOKS_INSTRUCTION}`);
    return;
  }

  const ourCommands = new Set(SPECS.map((spec) => hookCommand(ctx, spec.mode)));
  const result = await trustCodexHooks({
    home: ctx.home,
    ourCommands,
    spawnCommand: ctx.codexAppServerCommand,
    timeoutMs: ctx.codexTrustTimeoutMs,
    env: codexTrustEnv(ctx.home),
  });
  switch (result.status) {
    case 'trusted':
      ctx.log(`  ✓ Trusted ${result.trusted} Coordinate Codex hook${result.trusted === 1 ? '' : 's'} via the Codex app-server`);
      break;
    case 'already-trusted':
      ctx.log('  ✓ Coordinate Codex hooks already trusted');
      break;
    case 'none-found':
      ctx.log(`  ! Codex app-server did not list our hooks. ${HOOKS_INSTRUCTION}`);
      break;
    case 'failed':
      ctx.log(`  ! Could not trust Codex hooks automatically (${result.reason}). ${HOOKS_INSTRUCTION}`);
      break;
  }
}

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
        // An explicit non-interactive re-run (--trust-codex-hooks) may still
        // need to trust hooks installed by an earlier run.
        if (ctx.trustCodexHooks) await maybeTrustHooks(ctx);
        return;
      default:
        ctx.log(`  ✓ Installed real-time hooks in Codex (${file})`);
        if (result.backup) ctx.log(`  ✓ Backup: ${result.backup}`);
        await maybeTrustHooks(ctx);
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
