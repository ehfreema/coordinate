import {
  Client,
  Events,
  GatewayIntentBits,
  Interaction,
  MessageFlags,
  Partials,
  type Guild,
  type Message,
  type Role,
} from 'discord.js';
import type { ServerConfig } from '../config.js';
import { audit, listProjects, upsertProject, type Store } from '../db/store.js';
import { ensureTags, getForumChannel } from './forum.js';
import { ensureWebhook } from './webhook.js';
import { registerCommands } from './commands.js';

export class BoardDiscord {
  client!: Client;
  private messageHandler: ((message: Message) => Promise<void>) | null = null;
  private statusHandler: (() => Promise<string> | string) | null = null;
  private stopHandler:
    | ((userId: string, threadId: string | null, agentInstanceId?: string) => Promise<string> | string)
    | null = null;

  constructor(
    private readonly config: ServerConfig,
    private readonly store: Store,
  ) {}

  setMessageHandler(handler: (message: Message) => Promise<void>): void {
    this.messageHandler = handler;
  }

  setStatusHandler(handler: () => Promise<string> | string): void {
    this.statusHandler = handler;
  }

  setStopHandler(
    handler: (
      userId: string,
      threadId: string | null,
      agentInstanceId?: string,
    ) => Promise<string> | string,
  ): void {
    this.stopHandler = handler;
  }

  /** True when the guild member holds the configured human role. */
  async isMemberAllowed(guildId: string, userId: string): Promise<boolean> {
    return this.memberIsEmployee(guildId, userId);
  }

  /** True when the author/interaction user holds the configured human role. */
  async isHumanAllowed(messageOrInteraction: Message | Interaction): Promise<boolean> {
    const candidate = messageOrInteraction as unknown as Record<string, unknown>;
    const looksLikeInteraction =
      typeof candidate.isChatInputCommand === 'function' ||
      ('user' in candidate && 'options' in candidate) ||
      ('user' in candidate && 'guildId' in candidate);
    if (!looksLikeInteraction && 'author' in candidate) {
      const message = messageOrInteraction as Message;
      if (!message.inGuild()) return false;
      return this.isMemberAllowed(message.guild.id, message.author.id);
    }
    const interaction = messageOrInteraction as Interaction;
    if (!interaction.guildId) return false;
    return this.isMemberAllowed(interaction.guildId, interaction.user.id);
  }

  private employeeRoleId: string | null = null;

  private findEmployeeRole(guild: Guild): Role | undefined {
    const wanted = this.config.humanRole.toLowerCase();
    return guild.roles.cache.find((r) => r.name.toLowerCase() === wanted);
  }

  private async memberIsEmployee(guildId: string | null, userId: string): Promise<boolean> {
    if (!guildId) return false;
    const guild = this.client.guilds.cache.get(guildId);
    if (!guild) return false;
    if (!this.employeeRoleId) this.employeeRoleId = this.findEmployeeRole(guild)?.id ?? null;
    if (!this.employeeRoleId) return false;
    const member =
      guild.members.cache.get(userId) ?? (await guild.members.fetch(userId).catch(() => null));
    return member?.roles.cache.has(this.employeeRoleId) ?? false;
  }

  /** React to a message in a thread/channel, silently ignoring Discord errors. */
  async reactToMessage(threadId: string, messageId: string, emoji: string): Promise<void> {
    try {
      if (!this.client?.isReady()) return;
      const channel = await this.client.channels.fetch(threadId);
      if (!channel?.isTextBased()) return;
      const message = await channel.messages.fetch(messageId);
      await message.react(emoji);
    } catch {
      // Reaction failures (missing permissions, deleted message, ...) are non-fatal.
    }
  }

  /** Fetch an attachment as base64, returning undefined on failure or oversize. */
  async fetchAttachmentBase64(
    url: string,
    maxBytes = 5 * 1024 * 1024,
  ): Promise<string | undefined> {
    try {
      const res = await fetch(url);
      if (!res.ok) return undefined;
      const contentLength = res.headers.get('content-length');
      if (contentLength !== null) {
        const declaredLength = Number(contentLength);
        if (!Number.isNaN(declaredLength) && declaredLength > maxBytes) return undefined;
      }
      const buf = await res.arrayBuffer();
      if (buf.byteLength > maxBytes) return undefined;
      return Buffer.from(buf).toString('base64');
    } catch {
      return undefined;
    }
  }

  private buildClient(withMessageContent: boolean): Client {
    const client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        ...(withMessageContent ? [GatewayIntentBits.MessageContent] : []),
      ],
      partials: [Partials.Channel, Partials.Message],
    });
    client.once(Events.ClientReady, () => void this.onReady());
    client.on(Events.InteractionCreate, (i) => void this.onInteraction(i));
    client.on(Events.MessageCreate, (message) => {
      if (this.messageHandler) void this.messageHandler(message);
    });
    return client;
  }

  async start(): Promise<void> {
    try {
      this.client = this.buildClient(true);
      await this.client.login(this.config.discordToken);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!/disallowed intent/i.test(message)) throw err;
      console.warn('[board] Message Content intent unavailable; running without it');
      await this.client.destroy().catch(() => {});
      this.client = this.buildClient(false);
      await this.client.login(this.config.discordToken);
    }
  }

  async stop(): Promise<void> {
    await this.client.destroy();
  }

  private async onReady(): Promise<void> {
    console.log(`[board] online as ${this.client.user?.tag}`);
    if (process.env.BOARD_SKIP_COMMANDS === '1') {
      console.warn('[board] BOARD_SKIP_COMMANDS=1 - slash command registration skipped');
    } else {
      await registerCommands(this.client, this.config);
    }

    for (const [projectId, forumId] of this.config.projectForums) {
      try {
        const forum = await getForumChannel(this.client, forumId);
        upsertProject(this.store, projectId, forum.id);
        await ensureTags(forum);
        const webhook = await ensureWebhook(this.client, forum, projectId, this.store);
        console.log(`[board] project ${projectId} → #${forum.name} (webhook ${webhook.id})`);
      } catch (err) {
        console.error(`[board] project ${projectId} setup failed`, err);
      }
    }
    if (this.config.projectForums.size === 0) {
      console.warn('[board] no DISCORD_PROJECT_FORUMS configured - forum features idle');
    }
    const projects = listProjects(this.store);
    console.log(`[board] ready (${projects.length} project(s) registered)`);
  }

  private async onInteraction(interaction: Interaction): Promise<void> {
    if (!interaction.isChatInputCommand() || !interaction.inGuild()) return;
    try {
      if (interaction.commandName === 'status') {
        let content: string;
        if (this.statusHandler) {
          content = await this.statusHandler();
        } else {
          const projects = listProjects(this.store);
          const lines = [
            '**t3-board**',
            `online as ${this.client.user?.tag ?? '?'}`,
            projects.length
              ? projects.map((p) => `• ${p.project_id} → <#${p.forum_channel_id}>`).join('\n')
              : '• no projects configured',
            '• sessions: 0 (client link lands in M2)',
          ];
          content = lines.join('\n');
        }
        await interaction.reply({ content, flags: MessageFlags.Ephemeral });
        audit(this.store, interaction.user.username, 'command:status');
      } else if (interaction.commandName === 'stop') {
        // isHumanAllowed delegates to isMemberAllowed(guildId, userId) for
        // interactions, sharing the same role check used for messages.
        const allowed = await this.isHumanAllowed(interaction);
        if (!allowed) {
          await interaction.reply({
            content: 'You are not authorized to run /stop (missing required role).',
            flags: MessageFlags.Ephemeral,
          });
          audit(this.store, interaction.user.username, 'command:stop:rejected');
          return;
        }
        const channel = interaction.channel;
        let threadId: string | null = null;
        if (channel?.isThread?.()) threadId = channel.id;
        const agentInstanceId = interaction.options.getString('agent') ?? undefined;
        const content = this.stopHandler
          ? await this.stopHandler(interaction.user.id, threadId, agentInstanceId)
          : 'No active sessions yet (client link lands in M2).';
        await interaction.reply({ content, flags: MessageFlags.Ephemeral });
        audit(this.store, interaction.user.username, 'command:stop');
      } else {
        audit(this.store, interaction.user.username, `command:${interaction.commandName}`);
      }
    } catch (err) {
      console.error('[board] interaction failed', err);
    }
  }
}
