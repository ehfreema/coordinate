import type { HarnessAdapter } from './types.js';

const T = 10_000;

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
  },
};
