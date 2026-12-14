import { SlashCommandBuilder, type Client } from 'discord.js';
import type { ServerConfig } from '../config.js';

export async function registerCommands(client: Client, config: ServerConfig): Promise<void> {
  const guild = await client.guilds.fetch(config.guildId);
  await guild.commands.set(
    [
      new SlashCommandBuilder().setName('status').setDescription('Show board status'),
      new SlashCommandBuilder()
        .setName('stop')
        .setDescription('Stop listening / close a session')
        .addStringOption((o) =>
          o.setName('agent').setDescription('Instance id (optional)').setRequired(false),
        ),
    ].map((c) => c.toJSON()),
  );
  console.log(`[board] slash commands registered in ${guild.name}`);
}
