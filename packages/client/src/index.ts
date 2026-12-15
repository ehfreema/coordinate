import { PushWakeAdapter } from './adapters/index.js';
import { loadClientConfig } from './config.js';
import { startMcpServer, type McpServerHandle } from './mcp/server.js';
import { Link } from './net/link.js';
import { detectProject } from './project.js';

async function main(): Promise<void> {
  const config = loadClientConfig();

  let link: Link | undefined;
  let adapter: PushWakeAdapter | undefined;
  let mcp: McpServerHandle | undefined;
  const mutedStats = { dropped: 0 };

  async function connectLink(
    serverUrl: string,
    peerSecret: string,
    projectIdOverride?: string,
  ): Promise<void> {
    adapter?.stop();
    adapter = undefined;
    link?.close();
    link = undefined;

    const project = await detectProject({ override: projectIdOverride });
    const newAdapter = new PushWakeAdapter({
      wakeCmd: config.wakeCmd,
      wakeMaxPerHour: () => config.wakeMaxPerHour,
      ownInstanceId: () => link?.sessionInfo?.instanceId,
      notify: config.notify,
      onEvent: (frame) => mcp?.broadcastEvent(frame),
      mutedPeers: () => config.mutedPeers,
      onMutedDrop: () => {
        mutedStats.dropped += 1;
      },
    });
    adapter = newAdapter;
    const newLink = new Link({
      serverUrl,
      peerSecret,
      project,
      onPush: (frame) => newAdapter.onPush(frame),
    });
    link = newLink;
    adapter.start(link);
    link.start();

    console.log(
      `[board] project ${project.projectId} (${project.source})${project.branch ? ` on ${project.branch}` : ''}`,
    );
    console.log(`[board] link ${serverUrl}`);
  }

  if (config.peerSecret) {
    await connectLink(config.serverUrl, config.peerSecret, config.projectIdOverride);
  } else {
    console.log(`[board] setup mode: open http://127.0.0.1:${config.mcpPort}/ to connect`);
  }

  mcp = await startMcpServer({
    port: config.mcpPort,
    getLink: () => link,
    config,
    projectIdOverride: config.projectIdOverride,
    mutedStats,
    getWakeStats: () => adapter?.wakeStats() ?? null,
    onConfigure: async (v) => {
      config.serverUrl = v.serverUrl;
      config.peerSecret = v.peerSecret;
      config.projectIdOverride = v.projectIdOverride;
      config.wakeCmd = v.wakeCmd;
      config.wakeMaxPerHour = v.wakeMaxPerHour ?? config.wakeMaxPerHour;
      config.notify = v.notify ?? config.notify;
      if (v.mutedPeers !== undefined) config.mutedPeers = v.mutedPeers;
      await connectLink(v.serverUrl, v.peerSecret, v.projectIdOverride);
    },
  });

  console.log(`[board] GUI  http://127.0.0.1:${config.mcpPort}/`);
  console.log(`[board] MCP  http://127.0.0.1:${config.mcpPort}/mcp`);
  console.log(`[board] SSE  http://127.0.0.1:${config.mcpPort}/api/events`);

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[board] ${signal} received, shutting down`);
    adapter?.stop();
    link?.close();
    void mcp?.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[board] fatal', err);
  process.exit(1);
});
