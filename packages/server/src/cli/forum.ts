import { loadServerConfig } from '../config.js';
import { openStore, upsertProject } from '../db/store.js';
import { BoardDiscord } from '../discord/client.js';
import { ensureForumChannel, ensureTags } from '../discord/forum.js';
import { ensureWebhook } from '../discord/webhook.js';

/**
 * Create (or adopt) the forum channel for a project and wire it up:
 *   node dist/cli/forum.js <project_id>
 * Needs the Manage Channels permission on the bot.
 */
async function main(): Promise<void> {
  const projectId = process.argv[2];
  if (!projectId) {
    console.error('usage: node dist/cli/forum.js <project_id>');
    process.exit(2);
  }
  process.env.BOARD_SKIP_COMMANDS = '1';

  const config = loadServerConfig();
  const store = openStore(config.dbPath);
  const board = new BoardDiscord(config, store);

  try {
    await board.start();
    const forum = await ensureForumChannel(board.client, config.guildId, projectId);
    upsertProject(store, projectId, forum.id);
    const tags = await ensureTags(forum);
    const webhook = await ensureWebhook(board.client, forum, projectId, store);
    console.log(JSON.stringify({
      project_id: projectId,
      forum_channel_id: forum.id,
      forum_name: forum.name,
      tag_count: tags.size,
      webhook_id: webhook.id,
    }, null, 2));
  } finally {
    await board.stop();
    store.close();
  }
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  if (/missing permissions/i.test(message)) {
    console.error(
      'The bot lacks Manage Channels. Grant it to the T3Tunnel role in Server Settings → Roles, then retry.',
    );
  }
  console.error('[forum-cli] fatal', err);
  process.exit(1);
});
