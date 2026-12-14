import type { Store } from '../db/store.js';

export class LoopGuard {
  constructor(
    private readonly store: Store,
    private readonly limit = 6,
  ) {}

  consecutiveAgentCount(threadId: string): number {
    const rows = this.store
      .prepare(`
        SELECT author_kind FROM messages
        WHERE thread_id = ?
        ORDER BY created_at DESC, rowid DESC
        LIMIT ?
      `)
      .all(threadId, this.limit + 1) as { author_kind: string }[];
    let count = 0;
    for (const row of rows) {
      if (row.author_kind !== 'agent') break;
      count += 1;
    }
    return count;
  }

  isTripped(threadId: string): boolean {
    return this.consecutiveAgentCount(threadId) >= this.limit;
  }

  checkAfterAgentPost(threadId: string): { tripped: boolean; count: number } {
    const count = this.consecutiveAgentCount(threadId);
    return { tripped: count >= this.limit, count };
  }
}
