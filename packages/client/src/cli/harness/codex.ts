import type { HarnessAdapter } from './types.js';

const T = 10_000;

export const adapter: HarnessAdapter = {
  id: 'codex',
  name: 'Codex',
  async wire(ctx) {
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
  },
};
