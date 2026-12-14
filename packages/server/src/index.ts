import { createServer } from 'node:http';
import { loadServerConfig } from './config.js';
import { openStore } from './db/store.js';
import { BoardDiscord } from './discord/client.js';
import { attachLinkServer } from './net/wss.js';
import { BoardService } from './core/board.js';

async function main(): Promise<void> {
  const config = loadServerConfig();
  const store = openStore(config.dbPath);
  const discord = new BoardDiscord(config, store);
  const board = new BoardService(config, store, discord);
  discord.setMessageHandler((message) => board.onDiscordMessage(message));
  discord.setStatusHandler(() => board.handleSlashStatus());
  discord.setStopHandler((userId, threadId, agent) =>
    board.handleSlashStop(userId, threadId, agent),
  );

  const httpServer = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, discord: discord.client?.isReady() ?? false }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });

  const linkServer = attachLinkServer(httpServer, {
    store,
    onRequest: (conn, req) => board.handleRpc(conn, req),
    onConnect: (conn) => board.onConnect(conn),
    onDisconnect: (conn) => board.onDisconnect(conn),
    authRateLimitMax: config.authRateLimitMax,
    authRateLimitWindowMs: config.authRateLimitWindowMs,
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(config.port, config.host, () => {
      httpServer.off('error', reject);
      resolve();
    });
  });
  console.log(`[board] link server on ws://${config.host}:${config.port}/link`);

  if (process.env.BOARD_SKIP_DISCORD !== '1') {
    await discord.start();
  }

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[board] ${signal} received, shutting down`);
    httpServer.close();
    for (const socket of linkServer.clients) socket.terminate();
    void (discord.client ? discord.stop() : Promise.resolve()).finally(() => {
      // Give ws close handlers a tick to finish their audit writes.
      setTimeout(() => {
        store.close();
        process.exit(0);
      }, 50);
    });
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[board] fatal', err);
  process.exit(1);
});
