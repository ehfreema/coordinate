import { adapter as antigravity } from './antigravity.js';
import { adapter as claude } from './claude.js';
import { adapter as codex } from './codex.js';
import { adapter as opencode } from './opencode.js';
import { adapter as t3code } from './t3code.js';
import type { HarnessAdapter, WireContext } from './types.js';

export type { HarnessAdapter, RunResult, WireContext } from './types.js';

export const ADAPTERS: HarnessAdapter[] = [claude, codex, opencode, antigravity, t3code];

/** Wire every installed harness. One adapter failing never affects the others or the setup exit code. */
export async function wireHarnesses(ctx: WireContext): Promise<void> {
  for (const adapter of ADAPTERS) {
    try {
      await adapter.wire(ctx);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      ctx.log(`  ! ${adapter.name}: setup failed (${reason}). See docs/harnesses.md for manual steps.`);
    }
  }
}
