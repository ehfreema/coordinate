import { ForumChannel, ThreadChannel, Webhook, type Client } from 'discord.js';
import { getProject, saveWebhook, type Store } from '../db/store.js';

export interface PostOptions {
  title: string;
  body: string;
  appliedTags?: string[];
  username: string;
  avatarUrl?: string;
}

/**
 * Split `text` into chunks of at most `maxLen` characters.
 * Prefers splitting on the last newline within the window, then the last
 * space, then a hard cut at `maxLen`. Leading newline/space delimiters are
 * trimmed cleanly so chunks do not start with a separator, and no empty
 * chunks are returned (for text longer than `maxLen`).
 */
export function chunkMessage(text: string, maxLen = 2000): string[] {
  if (text.length <= maxLen) return [text];
  if (maxLen <= 0) return [text];

  const chunks: string[] = [];
  let rest = text;

  while (rest.length > maxLen) {
    const trimmed = rest.replace(/^[\r\n ]+/, '');
    if (trimmed !== rest) {
      rest = trimmed;
      if (rest.length <= maxLen) break;
    }
    const window = rest.slice(0, maxLen);
    let cut = window.lastIndexOf('\n');
    if (cut <= 0) {
      const spaceCut = window.lastIndexOf(' ');
      cut = spaceCut > 0 ? spaceCut : maxLen;
    }

    let chunk: string;
    let remainder: string;
    if (cut >= maxLen) {
      chunk = window;
      remainder = rest.slice(maxLen);
    } else {
      chunk = window.slice(0, cut);
      // A `\r\n` delimiter leaves a trailing `\r` on the chunk - drop it.
      if (rest[cut] === '\n' && chunk.endsWith('\r')) chunk = chunk.slice(0, -1);
      remainder = rest.slice(cut + 1);
    }

    // Trim leading newline/space cleanly without losing content words.
    remainder = remainder.replace(/^[\r\n ]+/, '');

    if (chunk.length > 0) chunks.push(chunk);
    if (remainder.length === 0) {
      rest = '';
      break;
    }
    rest = remainder;
  }

  if (rest.length > 0) chunks.push(rest);
  return chunks.filter((chunk) => chunk.length > 0);
}

/** Reuse the stored webhook for a project, creating one if needed. */
export async function ensureWebhook(
  client: Client,
  forum: ForumChannel,
  projectId: string,
  store: Store,
): Promise<Webhook> {
  const project = getProject(store, projectId);
  if (project?.webhook_id && project.webhook_token) {
    try {
      return await client.fetchWebhook(project.webhook_id, project.webhook_token);
    } catch {
      // webhook was deleted - recreate below
    }
  }
  const webhook = await forum.createWebhook({ name: 't3-board' });
  saveWebhook(store, projectId, webhook.id, webhook.token ?? '');
  return webhook;
}

/**
 * Post a message into an existing thread through the webhook,
 * unarchiving the thread first if Discord archived it.
 */
export async function postToThread(
  client: Client,
  webhook: Webhook,
  threadId: string,
  body: string,
  options: {
    username: string;
    avatarUrl?: string;
    files?: Array<string | { attachment: Buffer; name: string }>;
  },
): Promise<string> {
  const thread = await client.channels.fetch(threadId);
  if (!(thread instanceof ThreadChannel)) throw new Error(`Channel ${threadId} is not a thread`);
  if (thread.archived) await thread.setArchived(false, 't3-board post');

  const chunks = chunkMessage(body);
  const sent = await webhook.send({
    content: chunks[0],
    threadId: thread.id,
    username: options.username,
    avatarURL: options.avatarUrl,
    files: options.files,
    allowedMentions: { parse: [] },
  });
  for (const chunk of chunks.slice(1)) {
    await webhook.send({
      content: chunk,
      threadId: thread.id,
      username: options.username,
      avatarURL: options.avatarUrl,
      allowedMentions: { parse: [] },
    });
  }
  return sent.id;
}

/** Create a new forum post (= thread) through the webhook. */
export async function createForumPost(
  webhook: Webhook,
  forum: ForumChannel,
  options: PostOptions,
): Promise<{ threadId: string; messageId: string }> {
  const chunks = chunkMessage(options.body);
  const sent = await webhook.send({
    content: chunks[0],
    threadName: options.title.replace(/\s+/g, ' ').slice(0, 100),
    appliedTags: options.appliedTags?.slice(0, 5),
    username: options.username,
    avatarURL: options.avatarUrl,
    allowedMentions: { parse: [] },
  });
  for (const chunk of chunks.slice(1)) {
    await webhook.send({
      content: chunk,
      threadId: sent.channelId,
      username: options.username,
      avatarURL: options.avatarUrl,
      allowedMentions: { parse: [] },
    });
  }
  // For forum webhook posts the returned message lives in the new thread.
  return { threadId: sent.channelId, messageId: sent.id };
}
