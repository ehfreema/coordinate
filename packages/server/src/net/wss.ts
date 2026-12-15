import { randomUUID } from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import {
  BOARD_SERVER_VERSION,
  MIN_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  RPC_METHODS,
  parseClientFrame,
  type ClientFrame,
  type RpcError,
  type RpcRequest,
  type ServerFrame,
} from '@t3-board/shared';
import { audit, findPeerBySecretHash, type PeerRow, type Store } from '../db/store.js';
import { AuthRateLimiter, hashPeerSecret, verifyPeerSecret } from './auth.js';

const HELLO_TIMEOUT_MS = 10_000;

export interface PeerConnection {
  instanceId: string;
  sessionId: string;
  projectId: string | null;
  branch: string | null;
  headCommit: string | null;
  roles: string[];
  workspaceId?: string;
  socket: WebSocket;
  send(frame: ServerFrame): void;
}

export type RpcHandler = (conn: PeerConnection, req: RpcRequest) => Promise<unknown>;

export interface LinkServerOptions {
  store: Store;
  onRequest?: RpcHandler;
  rateLimiter?: AuthRateLimiter;
  authRateLimitMax?: number;
  authRateLimitWindowMs?: number;
  onConnect?: (conn: PeerConnection) => void;
  onDisconnect?: (conn: PeerConnection) => void;
}

function bearerToken(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (header?.startsWith('Bearer ')) return header.slice('Bearer '.length);
  return null;
}

/**
 * Attach the /link WebSocket endpoint to an existing HTTP server.
 * Peers authenticate with their secret before the upgrade completes.
 */
export function attachLinkServer(server: Server, options: LinkServerOptions): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 25 * 1024 * 1024 });
  const limiter =
    options.rateLimiter ??
    new AuthRateLimiter(options.authRateLimitMax, options.authRateLimitWindowMs);

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== '/link') {
      socket.destroy();
      return;
    }
    const rateLimitKey = req.socket.remoteAddress ?? 'unknown';
    if (limiter.isLimited(rateLimitKey)) {
      audit(options.store, 'unknown', 'link:rate-limited', rateLimitKey);
      socket.write('HTTP/1.1 429 Too Many Requests\r\n\r\n');
      socket.destroy();
      return;
    }
    const secret = bearerToken(req);
    const peer = secret
      ? findPeerBySecretHash(options.store, hashPeerSecret(secret))
      : undefined;
    if (!secret || !peer || peer.revoked_at || !verifyPeerSecret(secret, peer.secret_hash)) {
      limiter.recordFailure(rateLimitKey);
      audit(options.store, 'unknown', 'link:auth-failed', req.socket.remoteAddress ?? undefined);
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    limiter.reset(rateLimitKey);
    (req as IncomingMessage & { peer?: PeerRow }).peer = peer;
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  wss.on('connection', (socket: WebSocket, req: IncomingMessage) => {
    const peer = (req as IncomingMessage & { peer?: PeerRow }).peer;
    if (!peer) {
      socket.close();
      return;
    }
    const sessionId = `ses_${randomUUID()}`;
    let ready = false;

    const conn: PeerConnection = {
      instanceId: peer.instance_id,
      sessionId,
      projectId: null,
      branch: null,
      headCommit: null,
      roles: [],
      workspaceId: peer.workspace_id ?? 'default',
      socket,
      send: (frame) => {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(frame));
      },
    };

    const helloTimer = setTimeout(() => {
      if (!ready) {
        conn.send({ type: 'error', code: 'HELLO_TIMEOUT', message: 'No hello received' });
        socket.close();
      }
    }, HELLO_TIMEOUT_MS);

    socket.on('message', (data) => {
      void (async () => {
        let frame: ClientFrame;
        try {
          frame = parseClientFrame(data.toString());
        } catch {
          conn.send({ type: 'error', code: 'BAD_FRAME', message: 'Could not parse frame' });
          return;
        }

        if (!ready) {
          if (frame.type !== 'hello') {
            conn.send({ type: 'error', code: 'EXPECTED_HELLO', message: 'First frame must be hello' });
            socket.close();
            return;
          }
          clearTimeout(helloTimer);
          if (frame.protocolVersion < MIN_PROTOCOL_VERSION || frame.protocolVersion > PROTOCOL_VERSION) {
            conn.send({
              type: 'error',
              code: 'UPDATE_REQUIRED',
              message: `Protocol ${frame.protocolVersion} is not supported (server speaks ${PROTOCOL_VERSION}). Update your client.`,
            });
            socket.close();
            return;
          }
          ready = true;
          conn.projectId = frame.projectId ?? null;
          conn.branch = frame.branch ?? null;
          conn.headCommit = frame.headCommit ?? null;
          conn.roles = Array.isArray(frame.roles)
            ? frame.roles.filter((r): r is string => typeof r === 'string')
            : [];
          audit(options.store, peer.display_name, 'link:connected', `session ${sessionId}`);
          conn.send({
            type: 'welcome',
            protocolVersion: PROTOCOL_VERSION,
            instanceId: peer.instance_id,
            sessionId,
            projectId: frame.projectId ?? null,
            serverVersion: BOARD_SERVER_VERSION,
          });
          options.onConnect?.(conn);
          return;
        }

        if (frame.type === 'ping') {
          conn.send({ type: 'pong' });
          return;
        }

        if (frame.type === 'rpc') {
          const id = frame.id;
          if (!RPC_METHODS.includes(frame.method)) {
            const error: RpcError = { code: 'UNKNOWN_METHOD', message: `Unknown method ${frame.method}` };
            conn.send({ type: 'rpc_result', id, error });
            return;
          }
          try {
            const result = options.onRequest ? await options.onRequest(conn, frame) : undefined;
            conn.send({ type: 'rpc_result', id, result });
          } catch (err) {
            const error: RpcError = {
              code: 'RPC_FAILED',
              message: err instanceof Error ? err.message : String(err),
            };
            conn.send({ type: 'rpc_result', id, error });
          }
        }
      })();
    });

    socket.on('close', () => {
      clearTimeout(helloTimer);
      if (ready) options.onDisconnect?.(conn);
      audit(options.store, peer.display_name, 'link:disconnected', `session ${sessionId}`);
    });
    socket.on('error', (err) => {
      console.error('[link] socket error', err.message);
    });
  });

  return wss;
}
