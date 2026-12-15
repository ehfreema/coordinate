import { WebSocket } from 'ws';
import {
  BOARD_CLIENT_VERSION,
  PROTOCOL_VERSION,
  type ClientHello,
  type PushFrame,
  type RpcMethod,
  type RpcRequest,
  type ServerFrame,
  type ServerWelcome,
} from '@t3-board/shared';
import type { ProjectIdentity } from '../project.js';

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const DEFAULT_RPC_TIMEOUT_MS = 15_000;
const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;
const KEEPALIVE_INTERVAL_MS = 30_000;

export interface LinkOptions {
  serverUrl: string;
  peerSecret: string;
  project: ProjectIdentity;
  handshakeTimeoutMs?: number;
  onPush?: (frame: PushFrame) => void;
}

interface PendingCall {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

interface ConnectionWaiter {
  resolve(welcome: ServerWelcome): void;
  reject(error: Error): void;
}

/**
 * One outbound WebSocket to the board server: authenticates with the peer
 * secret, performs the hello/welcome handshake, correlates RPC calls, and
 * reconnects with exponential backoff until closed.
 */
export class Link {
  private readonly options: LinkOptions;
  private socket: WebSocket | undefined;
  private session: ServerWelcome | undefined;
  private readonly pending = new Map<string, PendingCall>();
  private readonly waiters = new Set<ConnectionWaiter>();
  private started = false;
  private closed = false;
  private backoffMs = INITIAL_BACKOFF_MS;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private handshakeTimer: NodeJS.Timeout | undefined;
  private keepaliveTimer: NodeJS.Timeout | undefined;
  private idCounter = 0;

  constructor(options: LinkOptions) {
    this.options = options;
  }

  get connected(): boolean {
    return this.session !== undefined;
  }

  get sessionInfo(): ServerWelcome | undefined {
    return this.session;
  }

  /** Update the workspace metadata sent in the hello frame on (re)connect. */
  updateProject(project: ProjectIdentity): void {
    this.options.project = project;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.connect();
  }

  /** Call an RPC method, waiting (up to the timeout) for a live connection. */
  async rpc<T>(method: RpcMethod, params?: unknown, timeoutMs = DEFAULT_RPC_TIMEOUT_MS): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    await this.waitForConnection(deadline);

    return new Promise<T>((resolve, reject) => {
      const socket = this.socket;
      if (!socket || socket.readyState !== WebSocket.OPEN) {
        reject(new Error('Lost connection to the board server'));
        return;
      }

      const id = `rpc_${++this.idCounter}`;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC ${method} timed out after ${timeoutMs}ms`));
      }, Math.max(0, deadline - Date.now()));

      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });

      const request: RpcRequest = { type: 'rpc', id, method, params };
      try {
        socket.send(JSON.stringify(request));
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /** Stop reconnecting and drop the connection; pending calls are rejected. */
  close(): void {
    this.closed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    clearTimeout(this.handshakeTimer);
    this.handshakeTimer = undefined;
    this.stopKeepalive();
    const socket = this.socket;
    this.socket = undefined;
    this.session = undefined;
    this.failWaiters(new Error('Link closed'));
    this.rejectPending(new Error('Link closed'));
    socket?.close();
  }

  private connect(): void {
    if (this.closed) return;

    let socket: WebSocket;
    try {
      socket = new WebSocket(this.options.serverUrl, {
        headers: { authorization: `Bearer ${this.options.peerSecret}` },
      });
    } catch (err) {
      console.error(`[link] could not connect to ${this.options.serverUrl}: ${errorMessage(err)}`);
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;

    this.handshakeTimer = setTimeout(() => {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = undefined;
      console.error(
        `[link] timed out waiting for the board server at ${this.options.serverUrl}; will reconnect`,
      );
      socket.terminate();
    }, this.options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS);

    socket.on('open', () => {
      const hello: ClientHello = {
        type: 'hello',
        protocolVersion: PROTOCOL_VERSION,
        clientVersion: BOARD_CLIENT_VERSION,
        projectId: this.options.project.projectId,
        branch: this.options.project.branch,
        headCommit: this.options.project.headCommit,
        workspacePath: this.options.project.workspacePath,
      };
      socket.send(JSON.stringify(hello));
    });

    socket.on('message', (data) => this.handleFrame(data.toString()));

    socket.on('unexpected-response', (_req, res) => {
      res.resume();
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = undefined;
      // Terminal auth/rate-limit rejections fail waiters early; other HTTP
      // failures stay transient so waiters can be fulfilled by a reconnect.
      if (res.statusCode === 401 || res.statusCode === 403 || res.statusCode === 429) {
        this.failWaiters(
          new Error(`Board server rejected the connection (HTTP ${res.statusCode ?? 'unknown'})`),
        );
      }
      socket.terminate();
    });

    socket.on('error', (err) => {
      console.error(`[link] ${err.message}`);
    });

    socket.on('close', () => {
      if (this.socket === socket) this.socket = undefined;
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = undefined;
      this.stopKeepalive();
      this.session = undefined;
      // Do NOT fail connection waiters here: a transient drop is followed by
      // an automatic reconnect, which resolves them (or their own deadline
      // timer fires). In-flight RPCs already sent on this socket do fail.
      this.rejectPending(new Error('Disconnected from the board server'));
      this.scheduleReconnect();
    });
  }

  private handleFrame(raw: string): void {
    let frame: ServerFrame;
    try {
      frame = JSON.parse(raw) as ServerFrame;
    } catch {
      console.error('[link] ignoring unparseable frame');
      return;
    }

    switch (frame.type) {
      case 'welcome': {
        clearTimeout(this.handshakeTimer);
        this.handshakeTimer = undefined;
        this.session = frame;
        this.backoffMs = INITIAL_BACKOFF_MS;
        this.startKeepalive();
        this.resolveWaiters(frame);
        console.log(`[link] connected as ${frame.instanceId} (session ${frame.sessionId})`);
        return;
      }
      case 'error': {
        if (frame.code === 'UPDATE_REQUIRED') {
          // Terminal: fail waiters early rather than letting them hang on a
          // reconnect that will only be rejected the same way.
          clearTimeout(this.handshakeTimer);
          this.handshakeTimer = undefined;
          this.failWaiters(new Error(frame.message || 'Board server requires an update'));
          if (!this.session) this.socket?.close();
          else console.error(`[link] server error ${frame.code}: ${frame.message}`);
          return;
        }
        if (!this.session) {
          clearTimeout(this.handshakeTimer);
          this.handshakeTimer = undefined;
          this.socket?.close();
        } else {
          console.error(`[link] server error ${frame.code}: ${frame.message}`);
        }
        return;
      }
      case 'rpc_result': {
        const call = this.pending.get(frame.id);
        if (!call) return;
        this.pending.delete(frame.id);
        clearTimeout(call.timer);
        if (frame.error) {
          // Preserve coded failures (ROOM_BUDGET, THREAD_PAUSED, …) in the
          // message agents see, instead of collapsing them to RPC_FAILED text.
          const code = frame.error.code;
          const err = new Error(
            code && code !== 'RPC_FAILED' ? `${code}: ${frame.error.message}` : frame.error.message,
          ) as Error & { code?: string };
          err.code = code;
          call.reject(err);
        } else call.resolve(frame.result);
        return;
      }
      case 'push': {
        this.options.onPush?.(frame);
        return;
      }
      case 'pong':
        return;
    }
  }

  /**
   * Wait for a live session until `deadline`. Waiters are resolved by the next
   * welcome frame and only rejected early on link.close(), a terminal HTTP
   * rejection, or UPDATE_REQUIRED — not on transient socket drops, so an
   * automatic reconnect can still fulfill them before their deadline.
   */
  private waitForConnection(deadline: number): Promise<ServerWelcome> {
    if (this.session) return Promise.resolve(this.session);
    if (this.closed) return Promise.reject(new Error('Link is closed'));
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return Promise.reject(new Error('Timed out waiting for the board server connection'));
    }

    return new Promise<ServerWelcome>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(waiter);
        reject(new Error('Timed out waiting for the board server connection'));
      }, remaining);
      const waiter: ConnectionWaiter = {
        resolve: (welcome) => {
          clearTimeout(timer);
          resolve(welcome);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
      this.waiters.add(waiter);
    });
  }

  private startKeepalive(): void {
    this.stopKeepalive();
    const socket = this.socket;
    if (!socket) return;
    this.keepaliveTimer = setInterval(() => {
      if (this.socket === socket && socket.readyState === WebSocket.OPEN) {
        try {
          socket.send(JSON.stringify({ type: 'ping' }));
        } catch {
          // Dropped socket: the close handler stops keepalive and reconnects.
        }
      }
    }, KEEPALIVE_INTERVAL_MS);
    this.keepaliveTimer.unref();
  }

  private stopKeepalive(): void {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = undefined;
    }
  }

  private resolveWaiters(welcome: ServerWelcome): void {
    const waiters = [...this.waiters];
    this.waiters.clear();
    for (const waiter of waiters) waiter.resolve(welcome);
  }

  private failWaiters(error: Error): void {
    const waiters = [...this.waiters];
    this.waiters.clear();
    for (const waiter of waiters) waiter.reject(error);
  }

  private rejectPending(error: Error): void {
    const calls = [...this.pending.values()];
    this.pending.clear();
    for (const call of calls) {
      clearTimeout(call.timer);
      call.reject(error);
    }
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, MAX_BACKOFF_MS);
    console.error(`[link] reconnecting in ${Math.round(delay / 1000)}s`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connect();
    }, delay);
    this.reconnectTimer.unref();
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
