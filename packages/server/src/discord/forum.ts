import { ChannelType, ForumChannel, type Client } from 'discord.js';
import type { ThreadStatus } from '@t3-board/shared';

export const KIND_TAGS = ['bug', 'feature', 'playtest', 'question', 'decision'] as const;
export const STATUS_TAGS = ['listening', 'working', 'closed'] as const;

export async function getForumChannel(client: Client, forumId: string): Promise<ForumChannel> {
  const channel = await client.channels.fetch(forumId);
  if (!(channel instanceof ForumChannel)) {
    throw new Error(`Channel ${forumId} is not a forum channel`);
  }
  return channel;
}

/**
 * Return the forum channel for a project, creating it if needed.
 * Requires the Manage Channels permission.
 */
export async function ensureForumChannel(
  client: Client,
  guildId: string,
  projectId: string,
): Promise<ForumChannel> {
  const guild = await client.guilds.fetch(guildId);
  const slug = (projectId.split('/').pop() ?? projectId)
    .replace(/[^A-Za-z0-9_-]/g, '-')
    .toLowerCase();
  const existing = guild.channels.cache.find(
    (c) => c.type === ChannelType.GuildForum && c.name === slug,
  );
  if (existing) return existing as ForumChannel;
  const created = await guild.channels.create({
    name: slug,
    type: ChannelType.GuildForum,
    topic: `t3-board project ${projectId}`,
    reason: 't3-board project forum',
  });
  return created as ForumChannel;
}

/**
 * Make sure the kind + status tags exist on the forum.
 * Returns a lowercase-name → tag-id map.
 */
export async function ensureTags(forum: ForumChannel): Promise<Map<string, string>> {
  const wanted = [...KIND_TAGS, ...STATUS_TAGS].map((name) => name.toLowerCase());
  const current = forum.availableTags;
  const missing = wanted.filter((name) => !current.some((t) => t.name.toLowerCase() === name));
  if (missing.length > 0) {
    if (current.length + missing.length > 20) {
      throw new Error('forum would exceed Discord\u2019s 20-tag limit');
    }
    await forum.setAvailableTags([
      ...current.map((t) => ({ name: t.name, moderated: t.moderated, emoji: t.emoji ?? undefined })),
      ...missing.map((name) => ({ name })),
    ]);
    console.log(`[board] added forum tags: ${missing.join(', ')}`);
  }
  const fresh = await forum.client.channels.fetch(forum.id, { force: true });
  const tags = fresh instanceof ForumChannel ? fresh.availableTags : forum.availableTags;
  return new Map(tags.map((t) => [t.name.toLowerCase(), t.id]));
}

/**
 * Set the single status tag on a thread, preserving its non-status tags.
 * Discord allows at most 5 applied tags, so non-status tags are capped to 4.
 */
export async function setThreadStatusTag(
  client: Client,
  forum: ForumChannel,
  threadId: string,
  status: ThreadStatus,
  tagMap?: Map<string, string>,
): Promise<void> {
  const tags = tagMap ?? (await ensureTags(forum));
  const thread = await client.channels.fetch(threadId);
  if (!thread?.isThread()) return;
  if (thread.archived) await thread.setArchived(false, 't3-board status tag');

  const statusTagIds = new Set(
    STATUS_TAGS.map((name) => tags.get(name)).filter(
      (id): id is string => id !== undefined,
    ),
  );
  const nextTags = thread.appliedTags
    .filter((id) => !statusTagIds.has(id))
    .slice(0, 4);
  const statusTagId = tags.get(status);
  if (statusTagId !== undefined) nextTags.push(statusTagId);

  const currentTags = thread.appliedTags;
  const identical =
    currentTags.length === nextTags.length &&
    currentTags.every((id, index) => id === nextTags[index]);
  if (identical) return;
  await thread.setAppliedTags(nextTags);
}

export async function archiveThread(
  client: Client,
  threadId: string,
  archived = true,
): Promise<void> {
  const thread = await client.channels.fetch(threadId);
  if (!thread?.isThread()) return;
  if (thread.archived !== archived) {
    await thread.setArchived(archived, archived ? 't3-board close' : 't3-board reopen');
  }
}

export async function deleteThreadChannel(
  client: Client,
  threadId: string,
): Promise<{ deleted: boolean; alreadyGone: boolean }> {
  let channel;
  try {
    channel = await client.channels.fetch(threadId);
  } catch (err) {
    const e = err as { code?: unknown; status?: unknown };
    if (e?.code === 10003 || e?.status === 404) {
      return { deleted: false, alreadyGone: true };
    }
    throw err;
  }
  if (!channel?.isThread()) {
    throw new Error(`Channel ${threadId} is not a thread`);
  }
  try {
    await channel.delete('t3-board thread deleted');
    return { deleted: true, alreadyGone: false };
  } catch (err) {
    const e = err as { code?: unknown; status?: unknown };
    if (e?.code === 10003 || e?.status === 404) {
      return { deleted: false, alreadyGone: true };
    }
    throw err;
  }
}
