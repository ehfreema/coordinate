import { createServer } from 'node:http';
import { loadServerConfig } from './config.js';
import {
  audit,
  createWorkspace,
  findWorkspaceByInviteCodeHash,
  issuePeer,
  openStore,
} from './db/store.js';
import { createRelayHandler } from './http/relay.js';
import { attachLinkServer } from './net/wss.js';
import { BoardService } from './core/board.js';

async function main(): Promise<void> {
  const config = loadServerConfig();
  const store = openStore(config.dbPath);
  const board = new BoardService(config, store);

  const getHealth = () => ({
    ok: true,
    mode: 'standalone',
    publicRelay: config.publicRelay,
  });

  const relayHandler = config.publicRelay
    ? createRelayHandler({
        store: {
          createWorkspace(workspaceId, name, inviteCodeHash, ownerId) {
            const row = createWorkspace(store, workspaceId, name, inviteCodeHash, ownerId);
            return { workspaceId: row.workspace_id, name: row.name };
          },
          findWorkspaceByInviteCodeHash(inviteCodeHash) {
            const row = findWorkspaceByInviteCodeHash(store, inviteCodeHash);
            return row ? { workspaceId: row.workspace_id, name: row.name } : undefined;
          },
          issuePeer(instanceId, ownerId, displayName, secretHash, workspaceId) {
            issuePeer(store, instanceId, ownerId, displayName, secretHash, workspaceId);
          },
          audit(actor, action, detail) {
            audit(store, actor, action, detail);
          },
        },
        publicUrl: config.publicUrl,
        getHealth,
      })
    : undefined;

  const httpServer = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(getHealth()));
        return;
      }
      if (relayHandler && (await relayHandler(req, res))) {
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    })().catch((err) => {
      console.error('[board] http request failed', err);
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'internal error' }));
      } else {
        res.end();
      }
    });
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
  console.log(
    `[board] link server on ws://${config.host}:${config.port}/link (mode=standalone${config.publicRelay ? ', publicRelay=on' : ''})`,
  );

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[board] ${signal} received, shutting down`);
    httpServer.close();
    for (const socket of linkServer.clients) socket.terminate();
    // Give ws close handlers a tick to finish their audit writes.
    setTimeout(() => {
      store.close();
      process.exit(0);
    }, 50);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[board] fatal', err);
  process.exit(1);
});
