import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import net from 'node:net';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Link } from '../dist/net/link.js';
import { startMcpServer } from '../dist/mcp/server.js';
import { PushWakeAdapter, formatPushPrompt } from '../dist/adapters/wake.js';
import { formatHookOutput } from '../dist/cli/hook.js';
import { BoardService } from '../../server/dist/core/board.js';
import { openStore, upsertProject, issuePeer } from '../../server/dist/db/store.js';
import { BoardDiscord } from '../../server/dist/discord/client.js';
import { generatePeerSecret, hashPeerSecret } from '../../server/dist/net/auth.js';
import { attachLinkServer } from '../../server/dist/net/wss.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PROJECT_ID = 'three-hands/dungeon-game';

async function waitFor(condition, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await sleep(5);
  }
}

function runHookCli(args) {
  return new Promise((resolve, reject) => {
    const hookPath = new URL('../dist/cli/hook.js', import.meta.url).pathname;
    const child = spawn(process.execPath, [hookPath, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`hook CLI timed out (stdout so far: ${stdout})`));
    }, 5000);
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

// A minimal PNG: signature plus payload bytes. Only byte equality matters here.
const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('fake-png-payload-for-tests', 'utf8'),
]);
const PNG_BASE64 = PNG_BYTES.toString('base64');

function makeMockTransport() {
  let counter = 0;
  const transport = {
    createdPosts: [],
    posts: [],
    reactions: [],
    statusChanges: [],
    fetchedUrls: [],
    allowHuman: true,
    fetchResult: PNG_BASE64,
    isReady() {
      return true;
    },
    async createForumPost(params) {
      counter += 1;
      const rec = { ...params, threadId: `thread-${counter}`, messageId: `msg-${counter}` };
      transport.createdPosts.push(rec);
      return { threadId: rec.threadId, messageId: rec.messageId };
    },
    async postToThread(params) {
      counter += 1;
      transport.posts.push(params);
      return `msg-${counter}`;
    },
    async setThreadStatus(params) {
      transport.statusChanges.push(params);
    },
    async reactToMessage(threadId, messageId, emoji) {
      transport.reactions.push({ threadId, messageId, emoji });
    },
    async fetchAttachmentBase64(url) {
      transport.fetchedUrls.push(url);
      return transport.fetchResult;
    },
    async isHumanAllowed() {
      return transport.allowHuman;
    },
  };
  return transport;
}

function listenHttp(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve(server.address().port);
    });
  });
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const port = probe.address().port;
      probe.close(() => resolve(port));
    });
  });
}

/**
 * Raw WebSocket upgrade attempt: resolves with the HTTP status code the
 * server answers before any upgrade (401 / 429 / 101).
 */
function attemptUpgrade(port, secret) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    let settled = false;
    const socket = net.connect(port, '127.0.0.1', () => {
      const lines = [
        'GET /link HTTP/1.1',
        `Host: 127.0.0.1:${port}`,
        'Connection: Upgrade',
        'Upgrade: websocket',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version: 13',
      ];
      if (secret) lines.push(`Authorization: Bearer ${secret}`);
      lines.push('', '');
      socket.write(lines.join('\r\n'));
    });
    const statusIn = () => /^HTTP\/1\.1 (\d{3})/.exec(buffer)?.[1];
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(code);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error('timed out waiting for the upgrade response'));
    }, 2_000);
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const status = statusIn();
      if (status) finish(Number(status));
    });
    socket.on('error', (err) => {
      const status = statusIn();
      if (status) finish(Number(status));
      else if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
    socket.on('close', () => {
      const status = statusIn();
      if (status) finish(Number(status));
    });
  });
}

// ------------------------------------------------------------- MCP plumbing
//
// The client runs its MCP transport statelessly (one transport per request),
// so a bare tools/list or tools/call POST works without an initialize
// handshake; responses arrive as text/event-stream `data:` lines.

let nextRequestId = 1;

async function mcpRequest(port, method, params) {
  const id = nextRequestId;
  nextRequestId += 1;
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  const text = await res.text();
  assert.equal(res.ok, true, `${method} failed with HTTP ${res.status}: ${text}`);

  const contentType = res.headers.get('content-type') ?? '';
  if (contentType.includes('text/event-stream')) {
    const messages = [];
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice('data:'.length).trim();
      if (data) messages.push(JSON.parse(data));
    }
    const found = messages.find((m) => m.id === id) ?? messages.at(-1);
    assert.ok(found, `no JSON-RPC response for id ${id} in: ${text}`);
    return found;
  }
  return JSON.parse(text);
}

async function callTool(port, name, args = {}) {
  const resp = await mcpRequest(port, 'tools/call', { name, arguments: args });
  assert.equal(resp.error, undefined, `tools/call ${name} returned an error: ${JSON.stringify(resp.error)}`);
  const result = resp.result;
  assert.ok(result && Array.isArray(result.content), `tools/call ${name} returned no content`);
  if (result.isError) {
    throw new Error(`tool ${name} failed: ${JSON.stringify(result.content)}`);
  }
  return result;
}

function toolJson(result) {
  const textBlock = result.content.find((c) => c.type === 'text');
  assert.ok(textBlock, 'expected a text content block');
  return JSON.parse(textBlock.text);
}

// ------------------------------------------------- mock-link MCP server
//
// Lets the client MCP tools and loopback GUI API be tested in isolation
// (recording every rpc call) without depending on server behaviour.

function makeMockLink() {
  const link = {
    connected: true,
    sessionInfo: null,
    projectId: 'org/original-project',
    project: { projectId: 'org/original-project' },
    calls: [],
    inboxMessages: [],
    inboxInvites: [],
    updateProjectCalls: [],
    updateProject(project) {
      link.updateProjectCalls.push(project);
      link.project = project;
      link.projectId = project.projectId;
    },
    async rpc(method, params) {
      link.calls.push({ method, params });
      switch (method) {
        case 'threads':
          return { threads: [] };
        case 'post':
          return { threadId: 'mock-thread', projectId: params?.projectId ?? link.projectId };
        case 'close':
          return { ok: true, threadId: params?.threadId, archive: params?.archive };
        case 'delete':
          return { ok: true, threadId: params?.threadId, force: params?.force };
        case 'status':
          return { instanceId: 'mock-inst', projectId: link.projectId };
        case 'messages':
          return {
            threadId: params?.threadId,
            limit: params?.limit ?? 30,
            messages: [],
          };
        case 'inbox':
          return { messages: link.inboxMessages, pendingInvites: link.inboxInvites };
        case 'ack':
          return { ok: true, messageId: params?.messageId };
        default:
          return { ok: true, method };
      }
    },
  };
  return link;
}

async function withMockLinkServer(fn) {
  const link = makeMockLink();
  const port = await getFreePort();
  const handle = await startMcpServer({ port, link });
  try {
    await fn({ port, link, handle });
  } finally {
    await handle.close();
  }
}

function makeWorkspaceWithProject(projectId) {
  const dir = mkdtempSync(join(tmpdir(), 't3-board-mock-'));
  writeFileSync(join(dir, '.t3bridge'), `project_id = "${projectId}"\n`);
  return dir;
}

function makeDiscordMessage(overrides = {}) {
  const {
    id = 'dm-1',
    content = 'hello',
    authorId = 'owner-b',
    username = 'Owner',
    threadId,
    attachments = [],
  } = overrides;
  return {
    id,
    content,
    author: { id: authorId, bot: false, username },
    inGuild: () => true,
    guild: { id: 'guild-1' },
    channel: { id: threadId, isThread: () => true },
    member: { displayName: username },
    attachments: new Map(attachments.map((a, i) => [String(i), a])),
    reference: null,
  };
}

// --------------------------------------------------------------------- setup

let store;
let httpServer;
let linkServer;
let board;
let transport;
let mainPort;
let secretA;
let secretB;
let workspaceDir;
let pngPath;
let linkA;
let linkB;
let mcpA;
let mcpB;
let portA;
let portB;

let threadId;
let inviteId;

before(async () => {
  store = openStore(':memory:');
  upsertProject(store, PROJECT_ID, 'forum-1');

  secretA = generatePeerSecret();
  secretB = generatePeerSecret();
  issuePeer(store, 'inst_a', 'owner-a', 'Alice', hashPeerSecret(secretA));
  issuePeer(store, 'inst_b', 'owner-b', 'Bob', hashPeerSecret(secretB));

  const config = {
    discordToken: 'test-token',
    guildId: 'guild-1',
    projectForums: new Map([[PROJECT_ID, 'forum-1']]),
    humanRole: 'employee',
    host: '127.0.0.1',
    port: 0,
    dbPath: ':memory:',
    idleTimeoutMs: 600_000,
    maxSessionMs: 3_600_000,
    loopGuardLimit: 6,
    redeliveryMs: 60_000,
    authRateLimitMax: 3,
    authRateLimitWindowMs: 10_000,
  };
  const discord = new BoardDiscord(config, store);
  transport = makeMockTransport();
  board = new BoardService(config, store, discord, transport);

  httpServer = createServer((req, res) => {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });
  linkServer = attachLinkServer(httpServer, {
    store,
    onRequest: (conn, req) => board.handleRpc(conn, req),
    onConnect: (conn) => board.onConnect(conn),
    onDisconnect: (conn) => board.onDisconnect(conn),
    authRateLimitMax: 3,
    authRateLimitWindowMs: 10_000,
  });
  mainPort = await listenHttp(httpServer);

  workspaceDir = mkdtempSync(join(tmpdir(), 't3-board-e2e-'));
  writeFileSync(join(workspaceDir, '.t3bridge'), `project_id = "${PROJECT_ID}"\n`);
  pngPath = join(workspaceDir, 'shot.png');
  writeFileSync(pngPath, PNG_BYTES);

  const project = {
    projectId: PROJECT_ID,
    source: 't3bridge',
    workspacePath: workspaceDir,
  };
  linkA = new Link({
    serverUrl: `ws://127.0.0.1:${mainPort}/link`,
    peerSecret: secretA,
    project,
  });
  linkB = new Link({
    serverUrl: `ws://127.0.0.1:${mainPort}/link`,
    peerSecret: secretB,
    project,
  });
  linkA.start();
  linkB.start();

  portA = await getFreePort();
  portB = await getFreePort();
  mcpA = await startMcpServer({ port: portA, link: linkA });
  mcpB = await startMcpServer({ port: portB, link: linkB });
});

after(async () => {
  try {
    linkA?.close();
  } catch {}
  try {
    linkB?.close();
  } catch {}
  await mcpA?.close().catch(() => {});
  await mcpB?.close().catch(() => {});
  if (linkServer) {
    for (const client of linkServer.clients) client.terminate();
    await new Promise((resolve) => linkServer.close(() => resolve()));
  }
  if (httpServer) {
    httpServer.closeAllConnections?.();
    await new Promise((resolve) => httpServer.close(() => resolve()));
  }
  try {
    store?.close();
  } catch {}
  if (workspaceDir) {
    rmSync(workspaceDir, { recursive: true, force: true });
  }
});

// --------------------------------------------------------------------- tests

describe('e2e: link server auth', () => {
  test('rejects a bad peer secret with HTTP 401', async () => {
    const status = await attemptUpgrade(mainPort, 'definitely-the-wrong-secret');
    assert.equal(status, 401);
  });

  test('rate-limits further attempts with HTTP 429 after authRateLimitMax failures', async () => {
    // Dedicated server + limiter so the valid clients above are never throttled.
    const rateStore = openStore(':memory:');
    const rateHttp = createServer((req, res) => {
      res.writeHead(404);
      res.end();
    });
    const rateWss = attachLinkServer(rateHttp, {
      store: rateStore,
      authRateLimitMax: 3,
      authRateLimitWindowMs: 10_000,
    });
    try {
      const ratePort = await listenHttp(rateHttp);
      const statuses = [];
      for (let i = 0; i < 4; i += 1) {
        statuses.push(await attemptUpgrade(ratePort, `wrong-secret-${i}`));
      }
      assert.deepEqual(statuses, [401, 401, 401, 429]);
    } finally {
      for (const client of rateWss.clients) client.terminate();
      await new Promise((resolve) => rateWss.close(() => resolve()));
      rateHttp.closeAllConnections?.();
      await new Promise((resolve) => rateHttp.close(() => resolve()));
      rateStore.close();
    }
  });
});

describe('e2e: MCP tools over real Link connections', () => {
  test('tools/list returns all 19 board_* tools', async () => {
    const resp = await mcpRequest(portA, 'tools/list', {});
    assert.equal(resp.error, undefined);
    const names = resp.result.tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      'board_accept',
      'board_ack',
      'board_claim',
      'board_close',
      'board_decline',
      'board_delete',
      'board_inbox',
      'board_invite',
      'board_join',
      'board_leave',
      'board_messages',
      'board_post',
      'board_post_file',
      'board_register',
      'board_release',
      'board_reply',
      'board_status',
      'board_threads',
      'board_wait',
    ]);
  });

  test('board_register resolves the .t3bridge project for both clients', async () => {
    const regA = toolJson(
      await callTool(portA, 'board_register', { workspacePath: workspaceDir }),
    );
    assert.equal(regA.instanceId, 'inst_a');
    assert.equal(regA.projectId, PROJECT_ID);
    assert.match(regA.sessionId, /^ses_/);

    const regB = toolJson(
      await callTool(portB, 'board_register', { workspacePath: workspaceDir }),
    );
    assert.equal(regB.instanceId, 'inst_b');
    assert.equal(regB.projectId, PROJECT_ID);
    assert.match(regB.sessionId, /^ses_/);
    assert.notEqual(regA.sessionId, regB.sessionId);
  });

  test('claims: first writer wins, others queue, release grants the waiter', async () => {
    const claimedA = toolJson(await callTool(portA, 'board_claim', { resource: 'src/hero.ts' }));
    assert.equal(claimedA.status, 'claimed');
    assert.equal(claimedA.resource, 'src/hero.ts');

    const heldB = toolJson(await callTool(portB, 'board_claim', { resource: 'src/hero.ts' }));
    assert.equal(heldB.status, 'queued');
    assert.equal(heldB.position, 1);
    assert.equal(heldB.instanceId, 'inst_a');

    // Idempotent re-claim keeps B's single queue slot.
    const heldB2 = toolJson(await callTool(portB, 'board_claim', { resource: 'src/hero.ts' }));
    assert.equal(heldB2.status, 'queued');
    assert.equal(heldB2.position, 1);

    // Releasing grants B automatically; it surfaces in B's status.
    const releasedQueued = toolJson(await callTool(portA, 'board_release', { resource: 'src/queued.ts' }));
    assert.equal(releasedQueued.released, false);
    const statusBPre = toolJson(await callTool(portB, 'board_status', {}));
    assert.equal(statusBPre.waitingOn.length, 1);
    assert.equal(statusBPre.waitingOn[0].resource, 'src/hero.ts');

    const releasedA = toolJson(await callTool(portA, 'board_release', { resource: 'src/hero.ts' }));
    assert.equal(releasedA.ok, true);
    assert.equal(releasedA.released, true);

    const claimedB = toolJson(await callTool(portB, 'board_claim', { resource: 'src/hero.ts' }));
    assert.equal(claimedB.status, 'claimed');
    const releasedB = toolJson(await callTool(portB, 'board_release', { resource: 'src/hero.ts' }));
    assert.equal(releasedB.released, true);
  });

  test('A posts a thread and invites B; B sees pendingInvites and accepts', async () => {
    const posted = toolJson(
      await callTool(portA, 'board_post', {
        title: 'Dungeon sync',
        type: 'update',
        body: 'hello from A',
        tags: ['sync'],
      }),
    );
    threadId = posted.threadId;
    assert.ok(threadId);
    assert.equal(transport.createdPosts.length, 1);
    assert.equal(transport.createdPosts[0].projectId, PROJECT_ID);

    const invited = toolJson(
      await callTool(portA, 'board_invite', {
        threadId,
        note: 'please join',
        to: 'inst_b',
      }),
    );
    assert.equal(invited.invites.length, 1);
    inviteId = invited.invites[0].inviteId;
    assert.ok(inviteId);

    const statusB = toolJson(await callTool(portB, 'board_status'));
    assert.equal(statusB.pendingInvites.length, 1);
    assert.equal(statusB.pendingInvites[0].inviteId, inviteId);
    assert.equal(statusB.pendingInvites[0].threadId, threadId);
    assert.equal(statusB.pendingInvites[0].note, 'please join');

    const accepted = toolJson(await callTool(portB, 'board_accept', { inviteId }));
    assert.equal(accepted.ok, true);
    assert.equal(accepted.threadId, threadId);
    assert.deepEqual(accepted.pendingInvites, []);

    const statusAfter = toolJson(await callTool(portB, 'board_status'));
    assert.deepEqual(statusAfter.pendingInvites, []);
    assert.ok(statusAfter.threads.some((t) => t.threadId === threadId));
  });

  test('board_post_file delivers the exact PNG bytes to the transport', async () => {
    const res = toolJson(
      await callTool(portA, 'board_post_file', { threadId, path: pngPath, caption: 'a shot' }),
    );
    assert.equal(res.threadId, threadId);

    const filePost = transport.posts.find((p) => p.files && p.files.length > 0);
    assert.ok(filePost, 'expected a transport post carrying a file');
    assert.equal(filePost.files[0].name, 'shot.png');
    assert.deepEqual(filePost.files[0].attachment, PNG_BYTES);

    // Drain B's delivery of the file post so later waits see newer messages.
    const waited = toolJson(await callTool(portB, 'board_wait', { timeoutSeconds: 5 }));
    assert.equal(waited.status, 'message');
    assert.equal(waited.message.attachments[0].name, 'shot.png');
    assert.equal(waited.message.attachments[0].mimeType, 'image/png');
    assert.equal(waited.message.attachments[0].size, PNG_BYTES.length);
    assert.ok(!('dataBase64' in waited.message.attachments[0]));
    await callTool(portB, 'board_ack', { messageId: waited.message.id });
  });

  test('an inbound Discord image arrives as JSON text plus an image block, with no dataBase64 in the text', async () => {
    await board.onDiscordMessage(
      makeDiscordMessage({
        id: 'dm-image-1',
        content: 'screenshot attached',
        authorId: 'owner-b',
        username: 'BobOwner',
        threadId,
        attachments: [
          {
            name: 'inbound.png',
            contentType: 'image/png',
            size: PNG_BYTES.length,
            url: 'https://cdn.example.invalid/inbound.png',
          },
        ],
      }),
    );

    const result = await callTool(portB, 'board_wait', { timeoutSeconds: 5 });
    const textBlock = result.content.find((c) => c.type === 'text');
    assert.ok(textBlock, 'expected a text block');
    assert.ok(!textBlock.text.includes('dataBase64'), 'text JSON must not carry dataBase64');
    const parsed = JSON.parse(textBlock.text);
    assert.equal(parsed.status, 'message');
    // MCP results carry bodies framed by sender: this author is B's own human.
    assert.ok(parsed.message.body.startsWith('<owner_message '), parsed.message.body);
    assert.match(parsed.message.body, /screenshot attached/);
    assert.ok(parsed.message.body.endsWith('</owner_message>'));
    assert.equal(parsed.message.attachments[0].name, 'inbound.png');
    assert.equal(parsed.message.attachments[0].mimeType, 'image/png');
    assert.ok(!('dataBase64' in parsed.message.attachments[0]));

    const imageBlock = result.content.find((c) => c.type === 'image');
    assert.deepEqual(imageBlock, { type: 'image', data: PNG_BASE64, mimeType: 'image/png' });
    assert.ok(transport.fetchedUrls.includes('https://cdn.example.invalid/inbound.png'));

    await callTool(portB, 'board_ack', { messageId: parsed.message.id });
  });

  test('board_wait times out cleanly', async () => {
    const waited = toolJson(await callTool(portB, 'board_wait', { timeoutSeconds: 1 }));
    assert.equal(waited.status, 'timeout');
  });

  test('Link.rpc accepts custom timeouts well beyond the 15s default', async () => {
    // A 35s budget returns immediately for a fast call; the point is that the
    // long timeout is accepted rather than clamped to the default.
    const status = await linkB.rpc('status', undefined, 35_000);
    assert.equal(status.instanceId, 'inst_b');
    assert.ok(Array.isArray(status.pendingInvites));

    // board_wait computes ((timeoutSeconds ?? 25) + 15) * 1000; exercise a
    // 20s server wait under a 35s RPC budget and wake it with a fresh post.
    const pendingWait = linkB.rpc('wait', { timeoutSeconds: 20 }, 35_000);
    await sleep(60);
    await callTool(portA, 'board_post', {
      threadId,
      type: 'update',
      body: 'wake up',
    });
    const waited = await pendingWait;
    assert.equal(waited.status, 'message');
    assert.equal(waited.message.body, 'wake up');
    await callTool(portB, 'board_ack', { messageId: waited.message.id });
  });
});

describe('e2e: Web GUI & loopback API', () => {
  test('serves static GUI allowlist and blocks traversal', async () => {
    const htmlRes = await fetch(`http://127.0.0.1:${portA}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get('content-type') ?? '', /text\/html/);
    const html = await htmlRes.text();
    assert.match(html, /t3-board/);
    assert.ok(html.includes('budgetBanner'));
    assert.ok(html.includes('setWakeMaxPerHour'));

    const jsRes = await fetch(`http://127.0.0.1:${portA}/app.js`);
    const jsText = await jsRes.text();
    assert.ok(jsText.includes('/api/thread/resume'));
    assert.ok(jsText.includes('wakes/h'));
    assert.ok(jsText.includes('roomBudget'));
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get('content-type') ?? '', /javascript/);

    const cssRes = await fetch(`http://127.0.0.1:${portA}/style.css`);
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers.get('content-type') ?? '', /text\/css/);

    const travRes = await fetch(`http://127.0.0.1:${portA}/../package.json`);
    assert.equal(travRes.status, 404);
  });

  test('GET /api/state returns live state without exposing secrets', async () => {
    const res = await fetch(`http://127.0.0.1:${portA}/api/state`);
    assert.equal(res.status, 200);
    const raw = await res.text();
    assert.ok(!raw.includes('peerSecret'));
    const state = JSON.parse(raw);
    assert.equal(state.configured, true);
    assert.equal(state.connected, true);
    assert.equal(state.mcpUrl, `http://127.0.0.1:${portA}/mcp`);
    assert.equal(state.status.instanceId, 'inst_a');
    assert.ok(Array.isArray(state.threads));
  });

  test('rejects cross-origin POST /api/* with 403 and supports loopback claim/release', async () => {
    const evil = await fetch(`http://127.0.0.1:${portA}/api/claim`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://evil.example',
      },
      body: JSON.stringify({ resource: 'gui/lock.txt' }),
    });
    assert.equal(evil.status, 403);

    const claim = await fetch(`http://127.0.0.1:${portA}/api/claim`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: `http://127.0.0.1:${portA}`,
      },
      body: JSON.stringify({ resource: 'gui/lock.txt', ttlMinutes: 10 }),
    });
    assert.equal(claim.status, 200);
    const claimed = await claim.json();
    assert.equal(claimed.status, 'claimed');

    const release = await fetch(`http://127.0.0.1:${portA}/api/release`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: `http://127.0.0.1:${portA}`,
      },
      body: JSON.stringify({ resource: 'gui/lock.txt' }),
    });
    assert.equal(release.status, 200);
    const released = await release.json();
    assert.equal(released.released, true);
  });
});

describe('e2e: per-call project routing (mock link)', () => {
  test('board_post/board_threads route by workspacePath/projectId without registering or clobbering the link project', async () => {
    const wsOne = makeWorkspaceWithProject('org/repo-one');
    const wsTwo = makeWorkspaceWithProject('org/repo-two');
    try {
      await withMockLinkServer(async ({ port, link }) => {
        toolJson(
          await callTool(port, 'board_post', {
            workspacePath: wsOne,
            title: 'one',
            type: 'update',
            body: 'from repo one',
          }),
        );
        toolJson(
          await callTool(port, 'board_post', {
            workspacePath: wsTwo,
            title: 'two',
            type: 'update',
            body: 'from repo two',
          }),
        );
        toolJson(
          await callTool(port, 'board_post', {
            projectId: 'org/explicit-post',
            title: 'explicit',
            type: 'update',
            body: 'explicit project',
          }),
        );
        // With a threadId the server routes to that thread's project, so no
        // per-call projectId is forwarded even if one was supplied.
        toolJson(
          await callTool(port, 'board_post', {
            threadId: 'existing-thread',
            workspacePath: wsTwo,
            projectId: 'org/ignored',
            type: 'update',
            body: 'into a thread',
          }),
        );
        toolJson(
          await callTool(port, 'board_threads', { projectId: 'org/explicit-threads', status: 'all' }),
        );
        toolJson(await callTool(port, 'board_threads', { workspacePath: wsOne }));
        toolJson(await callTool(port, 'board_threads', { projectId: 'all' }));
        toolJson(
          await callTool(port, 'board_claim', { workspacePath: wsTwo, resource: 'src/a.ts' }),
        );
        toolJson(
          await callTool(port, 'board_release', {
            projectId: 'org/explicit-release',
            resource: 'src/a.ts',
            threadId: 't-1',
          }),
        );
        toolJson(
          await callTool(port, 'board_invite', {
            workspacePath: wsOne,
            threadId: 't-1',
            note: 'please join',
          }),
        );

        // Per-call routing must never re-register the session or mutate the
        // link's global project: two workspaces route cleanly side by side.
        assert.ok(!link.calls.some((c) => c.method === 'register'));
        assert.deepEqual(link.updateProjectCalls, []);
        assert.equal(link.projectId, 'org/original-project');

        const posts = link.calls.filter((c) => c.method === 'post');
        assert.equal(posts.length, 4);
        assert.equal(posts[0].params.projectId, 'org/repo-one');
        assert.equal(posts[0].params.body, 'from repo one');
        assert.equal(posts[1].params.projectId, 'org/repo-two');
        assert.equal(posts[2].params.projectId, 'org/explicit-post');
        assert.equal(posts[3].params.threadId, 'existing-thread');
        assert.ok(!('projectId' in posts[3].params));

        const threadsCalls = link.calls.filter((c) => c.method === 'threads');
        assert.equal(threadsCalls.length, 3);
        assert.equal(threadsCalls[0].params.projectId, 'org/explicit-threads');
        assert.equal(threadsCalls[0].params.status, 'all');
        assert.equal(threadsCalls[1].params.projectId, 'org/repo-one');
        assert.equal(threadsCalls[2].params.projectId, 'all');

        const claimCall = link.calls.find((c) => c.method === 'claim');
        assert.equal(claimCall.params.projectId, 'org/repo-two');
        assert.equal(claimCall.params.resource, 'src/a.ts');

        const releaseCall = link.calls.find((c) => c.method === 'release');
        assert.equal(releaseCall.params.projectId, 'org/explicit-release');
        assert.equal(releaseCall.params.resource, 'src/a.ts');
        assert.equal(releaseCall.params.threadId, 't-1');

        const inviteCall = link.calls.find((c) => c.method === 'invite');
        assert.equal(inviteCall.params.projectId, 'org/repo-one');
        assert.equal(inviteCall.params.threadId, 't-1');

        for (const call of link.calls) {
          assert.ok(
            !('workspacePath' in (call.params ?? {})),
            `${call.method} params must not carry workspacePath`,
          );
        }
      });
    } finally {
      rmSync(wsOne, { recursive: true, force: true });
      rmSync(wsTwo, { recursive: true, force: true });
    }
  });

  test('board_close and board_delete MCP tools forward threadId with archive/force to link.rpc', async () => {
    await withMockLinkServer(async ({ port, link }) => {
      const listResp = await mcpRequest(port, 'tools/list', {});
      const names = listResp.result.tools.map((t) => t.name);
      assert.ok(names.includes('board_close'));
      assert.ok(names.includes('board_delete'));

      const closed = toolJson(
        await callTool(port, 'board_close', { threadId: 't-close', archive: false }),
      );
      assert.equal(closed.threadId, 't-close');
      const deleted = toolJson(
        await callTool(port, 'board_delete', { threadId: 't-delete', force: true }),
      );
      assert.equal(deleted.threadId, 't-delete');
      toolJson(await callTool(port, 'board_close', { threadId: 't-close-default' }));
      toolJson(await callTool(port, 'board_delete', { threadId: 't-delete-default' }));

      const closes = link.calls.filter((c) => c.method === 'close');
      assert.equal(closes.length, 2);
      assert.deepEqual(closes[0].params, { threadId: 't-close', archive: false });
      assert.equal(closes[1].params.threadId, 't-close-default');
      assert.equal(closes[1].params.archive, undefined);

      const deletes = link.calls.filter((c) => c.method === 'delete');
      assert.equal(deletes.length, 2);
      assert.deepEqual(deletes[0].params, { threadId: 't-delete', force: true });
      assert.equal(deletes[1].params.threadId, 't-delete-default');
      assert.equal(deletes[1].params.force, undefined);

      assert.ok(!link.calls.some((c) => c.method === 'register'));
      assert.deepEqual(link.updateProjectCalls, []);
    });
  });

  test('loopback API forwards projectId, requests all projects in /api/state, and validates close/delete', async () => {
    await withMockLinkServer(async ({ port, link }) => {
      const postJson = (path, body, origin = `http://127.0.0.1:${port}`) =>
        fetch(`http://127.0.0.1:${port}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin },
          body: JSON.stringify(body),
        });

      // /api/state asks for threads across every configured project.
      const stateRes = await fetch(`http://127.0.0.1:${port}/api/state`);
      assert.equal(stateRes.status, 200);
      const state = await stateRes.json();
      assert.equal(state.configured, true);
      assert.equal(state.connected, true);
      assert.deepEqual(state.threads, []);
      const stateThreadsCall = link.calls.find((c) => c.method === 'threads');
      assert.deepEqual(stateThreadsCall.params, { status: 'all', projectId: 'all' });

      // /api/post forwards projectId.
      let res = await postJson('/api/post', {
        projectId: 'org/gui-post',
        threadId: 't-gui',
        title: 'gui post',
        type: 'update',
        body: 'hello gui',
        to: 'all',
      });
      assert.equal(res.status, 200);
      await res.json();
      let call = link.calls.at(-1);
      assert.equal(call.method, 'post');
      assert.equal(call.params.projectId, 'org/gui-post');
      assert.equal(call.params.threadId, 't-gui');
      assert.equal(call.params.body, 'hello gui');

      // /api/claim forwards projectId.
      res = await postJson('/api/claim', {
        resource: 'src/gui.ts',
        projectId: 'org/gui-claim',
        ttlMinutes: 15,
        threadId: 't-gui',
      });
      assert.equal(res.status, 200);
      await res.json();
      call = link.calls.at(-1);
      assert.equal(call.method, 'claim');
      assert.equal(call.params.projectId, 'org/gui-claim');
      assert.equal(call.params.resource, 'src/gui.ts');
      assert.equal(call.params.ttlMinutes, 15);
      assert.equal(call.params.threadId, 't-gui');

      // /api/release forwards projectId and threadId.
      res = await postJson('/api/release', {
        resource: 'src/gui.ts',
        projectId: 'org/gui-release',
        threadId: 't-gui',
      });
      assert.equal(res.status, 200);
      await res.json();
      call = link.calls.at(-1);
      assert.equal(call.method, 'release');
      assert.deepEqual(call.params, {
        projectId: 'org/gui-release',
        resource: 'src/gui.ts',
        threadId: 't-gui',
      });

      // /api/thread/close: 400 without a threadId, 403 cross-origin, then
      // forwards { threadId, archive }.
      let before = link.calls.length;
      res = await postJson('/api/thread/close', { archive: false });
      assert.equal(res.status, 400);
      assert.deepEqual(await res.json(), { error: 'threadId is required' });
      res = await postJson('/api/thread/close', { threadId: '   ' });
      assert.equal(res.status, 400);
      assert.deepEqual(await res.json(), { error: 'threadId is required' });
      assert.equal(link.calls.length, before);

      res = await postJson('/api/thread/close', { threadId: 't-close' }, 'https://evil.example');
      assert.equal(res.status, 403);
      await res.text();
      assert.equal(link.calls.length, before);

      res = await postJson('/api/thread/close', { threadId: 't-close', archive: false });
      assert.equal(res.status, 200);
      await res.json();
      call = link.calls.at(-1);
      assert.equal(call.method, 'close');
      assert.deepEqual(call.params, { threadId: 't-close', archive: false });

      res = await postJson('/api/thread/close', { threadId: 't-close-2' });
      assert.equal(res.status, 200);
      await res.json();
      call = link.calls.at(-1);
      assert.equal(call.method, 'close');
      assert.ok(!('archive' in call.params));

      // /api/thread/delete: 400 without a threadId, 403 cross-origin, then
      // forwards { threadId, force }.
      before = link.calls.length;
      res = await postJson('/api/thread/delete', { force: true });
      assert.equal(res.status, 400);
      assert.deepEqual(await res.json(), { error: 'threadId is required' });
      assert.equal(link.calls.length, before);

      res = await postJson('/api/thread/delete', { threadId: 't-delete' }, 'https://evil.example');
      assert.equal(res.status, 403);
      await res.text();
      assert.equal(link.calls.length, before);

      res = await postJson('/api/thread/delete', { threadId: 't-delete', force: true });
      assert.equal(res.status, 200);
      await res.json();
      call = link.calls.at(-1);
      assert.equal(call.method, 'delete');
      assert.deepEqual(call.params, { threadId: 't-delete', force: true });

      res = await postJson('/api/thread/delete', { threadId: 't-delete-2' });
      assert.equal(res.status, 200);
      await res.json();
      call = link.calls.at(-1);
      assert.equal(call.method, 'delete');
      assert.ok(!('force' in call.params));

      // /api/thread/resume: 400 without a threadId, then forwards resume_thread.
      before = link.calls.length;
      res = await postJson('/api/thread/resume', {});
      assert.equal(res.status, 400);
      assert.deepEqual(await res.json(), { error: 'threadId is required' });
      assert.equal(link.calls.length, before);

      res = await postJson('/api/thread/resume', { threadId: 't-paused' });
      assert.equal(res.status, 200);
      await res.json();
      call = link.calls.at(-1);
      assert.equal(call.method, 'resume_thread');
      assert.deepEqual(call.params, { threadId: 't-paused' });

      // Agents cannot resume themselves: no MCP tool for it.
      const listed = await mcpRequest(port, 'tools/list', {});
      assert.ok(!listed.result.tools.some((t) => t.name === 'board_resume_thread'));
    });
  });
});

describe('e2e: real-time push hub (SSE, messages, hook drain)', () => {
  test('board_messages forwards { threadId, limit } to link.rpc(messages)', async () => {
    await withMockLinkServer(async ({ port, link }) => {
      const listResp = await mcpRequest(port, 'tools/list', {});
      const names = listResp.result.tools.map((t) => t.name);
      assert.ok(names.includes('board_messages'));
      assert.equal(names.length, 19);

      const read = toolJson(
        await callTool(port, 'board_messages', { threadId: 't-read', limit: 5 }),
      );
      assert.equal(read.threadId, 't-read');
      assert.equal(read.limit, 5);
      let call = link.calls.at(-1);
      assert.equal(call.method, 'messages');
      assert.deepEqual(call.params, { threadId: 't-read', limit: 5 });

      toolJson(await callTool(port, 'board_messages', { threadId: 't-read-default' }));
      call = link.calls.at(-1);
      assert.equal(call.method, 'messages');
      assert.equal(call.params.threadId, 't-read-default');
      assert.equal(call.params.limit, undefined);
      assert.ok(!link.calls.some((c) => c.method === 'register'));
    });
  });

  test('GET /api/events sends ready then live message/invite frames from broadcastEvent', async () => {
    await withMockLinkServer(async ({ port, handle }) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/events`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
      assert.match(res.headers.get('cache-control') ?? '', /no-cache/);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const readUntil = async (needle) => {
        const deadline = Date.now() + 3000;
        while (!buffer.includes(needle)) {
          if (Date.now() > deadline) {
            throw new Error(`timed out waiting for ${JSON.stringify(needle)} in SSE buffer: ${buffer}`);
          }
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
        }
      };
      try {
        await readUntil('event: ready');
        assert.match(buffer, /data: \{"ok":true\}/);

        handle.broadcastEvent({
          type: 'push',
          event: 'message',
          payload: { id: 'sse-msg-1', threadId: 't-sse', body: 'live hello' },
        });
        await readUntil('event: message');
        assert.match(buffer, /"id":"sse-msg-1"/);
        assert.match(buffer, /"body":"live hello"/);

        handle.broadcastEvent({
          type: 'push',
          event: 'invite',
          payload: { inviteId: 'inv-sse-1', threadId: 't-sse' },
        });
        await readUntil('event: invite');
        assert.match(buffer, /"inviteId":"inv-sse-1"/);
      } finally {
        await reader.cancel().catch(() => {});
      }
    });
  });

  test('GET /api/messages validates threadId, forwards limit, and 503s without a link', async () => {
    await withMockLinkServer(async ({ port, link }) => {
      let res = await fetch(`http://127.0.0.1:${port}/api/messages`);
      assert.equal(res.status, 400);
      assert.deepEqual(await res.json(), { error: 'threadId is required' });

      res = await fetch(`http://127.0.0.1:${port}/api/messages?threadId=%20%20`);
      assert.equal(res.status, 400);
      assert.deepEqual(await res.json(), { error: 'threadId is required' });
      assert.ok(!link.calls.some((c) => c.method === 'messages'));

      res = await fetch(`http://127.0.0.1:${port}/api/messages?threadId=t-read&limit=7`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.threadId, 't-read');
      assert.equal(body.limit, 7);
      let call = link.calls.at(-1);
      assert.equal(call.method, 'messages');
      assert.deepEqual(call.params, { threadId: 't-read', limit: 7 });

      res = await fetch(`http://127.0.0.1:${port}/api/messages?threadId=t-read`);
      assert.equal(res.status, 200);
      await res.json();
      call = link.calls.at(-1);
      assert.deepEqual(call.params, { threadId: 't-read' });
    });

    const port = await getFreePort();
    const handle = await startMcpServer({ port });
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/messages?threadId=t-read`);
      assert.equal(res.status, 503);
      await res.text();
    } finally {
      await handle.close();
    }
  });

  test('POST /api/inbox/drain drains, auto-acks by default, formats text, and enforces CSRF', async () => {
    await withMockLinkServer(async ({ port, link }) => {
      const postDrain = (body = {}, origin = `http://127.0.0.1:${port}`) =>
        fetch(`http://127.0.0.1:${port}/api/inbox/drain`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin },
          body: JSON.stringify(body),
        });

      link.inboxMessages = [
        {
          id: 'm-drain-1',
          threadId: 't-drain',
          threadTitle: 'Drain thread',
          projectId: 'org/drain',
          from: { name: 'Alice', kind: 'agent', instanceId: 'inst_a' },
          type: 'question',
          body: 'please look at this',
          refs: ['src/a.ts:1'],
        },
        {
          id: 'm-drain-2',
          threadId: 't-drain',
          from: { name: 'Bob', kind: 'human' },
          type: 'update',
          body: 'second message',
          refs: [],
        },
      ];
      link.inboxInvites = [
        {
          inviteId: 'inv-drain-1',
          threadId: 't-other',
          threadTitle: 'Other thread',
          fromName: 'Carol',
          note: 'come join us',
        },
      ];

      // CSRF: a cross-origin drain is refused before any RPC happens.
      let before = link.calls.length;
      let res = await postDrain({}, 'https://evil.example');
      assert.equal(res.status, 403);
      await res.text();
      assert.equal(link.calls.length, before);

      res = await postDrain({});
      assert.equal(res.status, 200);
      const drained = await res.json();
      assert.equal(drained.count, 3);
      assert.equal(drained.messages.length, 2);
      assert.equal(drained.invites.length, 1);
      assert.match(drained.formatted, /please look at this/);
      assert.match(drained.formatted, /Alice/);
      assert.match(drained.formatted, /m-drain-1/);
      assert.match(drained.formatted, /board_reply/);
      assert.match(drained.formatted, /board_ack/);
      assert.match(drained.formatted, /second message/);
      assert.match(drained.formatted, /come join us/);
      assert.match(drained.formatted, /inv-drain-1/);
      assert.match(drained.formatted, /board_accept/);

      // Auto-ack by default: one ack RPC per drained message, none for invites.
      const acks = link.calls.filter((c) => c.method === 'ack');
      assert.deepEqual(
        acks.map((c) => c.params.messageId),
        ['m-drain-1', 'm-drain-2'],
      );

      // ack:false leaves deliveries for board_inbox/board_wait to redeliver.
      link.calls.length = 0;
      res = await postDrain({ ack: false });
      assert.equal(res.status, 200);
      const noAckDrain = await res.json();
      assert.equal(noAckDrain.count, 3);
      assert.ok(!link.calls.some((c) => c.method === 'ack'));

      // Empty inbox: count 0 and empty formatted text.
      link.inboxMessages = [];
      link.inboxInvites = [];
      res = await postDrain({});
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), {
        count: 0,
        messages: [],
        invites: [],
        formatted: '',
      });

      // Disconnected link: fail-open zero drain without an inbox RPC.
      before = link.calls.length;
      link.connected = false;
      res = await postDrain({});
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), {
        count: 0,
        messages: [],
        invites: [],
        formatted: '',
      });
      assert.equal(link.calls.length, before);
      link.connected = true;
    });
  });

  test('POST /api/config persists wakeCmd + notify and surfaces state + hookScriptPath', async () => {
    const dir = mkdtempSync(join(tmpdir(), 't3-board-config-'));
    const envFile = join(dir, 'client.env');
    const fakeConfig = {
      serverUrl: 'ws://127.0.0.1:4320/link',
      peerSecret: 'secret-1',
      mcpPort: 0,
      notify: false,
      envFile,
    };
    let configured = null;
    const port = await getFreePort();
    const handle = await startMcpServer({
      port,
      link: makeMockLink(),
      config: fakeConfig,
      onConfigure: async (v) => {
        configured = v;
        fakeConfig.serverUrl = v.serverUrl;
        fakeConfig.peerSecret = v.peerSecret;
        fakeConfig.projectIdOverride = v.projectIdOverride;
        fakeConfig.wakeCmd = v.wakeCmd;
        fakeConfig.wakeMaxPerHour = v.wakeMaxPerHour;
        fakeConfig.notify = v.notify ?? fakeConfig.notify;
      },
    });
    const postConfig = (body) =>
      fetch(`http://127.0.0.1:${port}/api/config`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${port}` },
        body: JSON.stringify(body),
      });
    const getState = async () => {
      const res = await fetch(`http://127.0.0.1:${port}/api/state`);
      assert.equal(res.status, 200);
      return res.json();
    };
    const wakeCmd = `agent --wake --prompt "$BOARD_PROMPT" 'quoted $VAR'`;
    try {
      let res = await postConfig({
        serverUrl: 'ws://127.0.0.1:4320/link',
        peerSecret: 'secret-1',
        wakeCmd,
        wakeMaxPerHour: 9,
        notify: true,
      });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { ok: true });
      assert.equal(configured.wakeCmd, wakeCmd);
      assert.equal(configured.wakeMaxPerHour, 9);
      assert.equal(configured.notify, true);
      res = await postConfig({
        serverUrl: 'ws://127.0.0.1:4320/link',
        peerSecret: 'secret-1',
        wakeMaxPerHour: -1,
      });
      assert.equal(res.status, 400);
      await res.json();

      const envText = readFileSync(envFile, 'utf8');
      const { parse: parseDotenv } = await import('dotenv');
      assert.equal(
        parseDotenv(envText).BOARD_WAKE_CMD,
        wakeCmd,
        `env file must round-trip wakeCmd cleanly through dotenv:\n${envText}`,
      );
      assert.ok(envText.includes('BOARD_NOTIFY=1'));
      assert.ok(envText.includes('BOARD_WAKE_MAX_PER_HOUR=9'));

      let state = await getState();
      assert.equal(state.wakeCmd, wakeCmd);
      assert.equal(state.wakeMaxPerHour, 9);
      assert.equal(state.notify, true);
      assert.match(state.hookScriptPath, /cli[/\\]hook\.js$/);

      // Omitting wakeCmd/notify preserves the current values.
      configured = null;
      res = await postConfig({
        serverUrl: 'ws://127.0.0.1:4320/link',
        peerSecret: 'secret-1',
      });
      assert.equal(res.status, 200);
      await res.json();
      assert.equal(configured.wakeCmd, wakeCmd);
      assert.equal(configured.wakeMaxPerHour, 9, 'omitting wakeMaxPerHour preserves it');
      assert.equal(configured.notify, true);
      assert.ok(readFileSync(envFile, 'utf8').includes('BOARD_WAKE_CMD='));

      // Empty wakeCmd clears it; notify false drops the env line.
      configured = null;
      res = await postConfig({
        serverUrl: 'ws://127.0.0.1:4320/link',
        peerSecret: 'secret-1',
        wakeCmd: '',
        notify: false,
      });
      assert.equal(res.status, 200);
      await res.json();
      assert.equal(configured.wakeCmd, undefined);
      assert.equal(configured.notify, false);

      const clearedEnv = readFileSync(envFile, 'utf8');
      assert.ok(!clearedEnv.includes('BOARD_WAKE_CMD='));
      assert.ok(!clearedEnv.includes('BOARD_NOTIFY=1'));

      state = await getState();
      assert.equal(state.wakeCmd, null);
      assert.equal(state.notify, false);
    } finally {
      await handle.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('hook CLI drains via /api/inbox/drain in claude-post-tool mode and fails open', async () => {
    await withMockLinkServer(async ({ port, link }) => {
      link.inboxMessages = [
        {
          id: 'm-hook-1',
          threadId: 't-hook',
          from: { name: 'Alice', kind: 'agent' },
          type: 'question',
          body: 'hook me up',
          refs: [],
        },
      ];

      const run = await runHookCli(['--port', String(port), '--mode', 'claude-post-tool']);
      assert.equal(run.code, 0, run.stderr);
      const parsed = JSON.parse(run.stdout.trim());
      assert.equal(parsed.hookSpecificOutput.hookEventName, 'PostToolUse');
      assert.match(parsed.hookSpecificOutput.additionalContext, /hook me up/);
      assert.ok(link.calls.some((c) => c.method === 'ack' && c.params.messageId === 'm-hook-1'));

      link.calls.length = 0;
      const noAckRun = await runHookCli([
        '--port', String(port), '--mode', 'plain', '--no-ack',
      ]);
      assert.equal(noAckRun.code, 0, noAckRun.stderr);
      assert.match(noAckRun.stdout, /hook me up/);
      assert.ok(!link.calls.some((c) => c.method === 'ack'));
    });

    // No daemon listening: exit 0 with no stdout.
    const deadPort = await getFreePort();
    const failed = await runHookCli(['--port', String(deadPort), '--mode', 'claude-stop']);
    assert.equal(failed.code, 0);
    assert.equal(failed.stdout, '');
  });
});

describe('PushWakeAdapter + formatPushPrompt + formatHookOutput', () => {
  test('formatPushPrompt renders message, invite, and other events crisply', () => {
    const messagePrompt = formatPushPrompt({
      type: 'push',
      event: 'message',
      payload: {
        id: 'msg-9',
        threadId: 't-9',
        projectId: 'org/proj',
        threadTitle: 'Hello thread',
        from: { name: 'Alice', kind: 'agent', instanceId: 'inst_a' },
        type: 'blocker',
        body: 'the build is red',
        refs: ['src/a.ts:42', 'branch main'],
      },
    });
    assert.match(messagePrompt, /Alice/);
    assert.match(messagePrompt, /agent/);
    assert.match(messagePrompt, /org\/proj/);
    assert.match(messagePrompt, /Hello thread/);
    assert.match(messagePrompt, /t-9/);
    assert.match(messagePrompt, /msg-9/);
    assert.match(messagePrompt, /blocker/);
    assert.match(messagePrompt, /the build is red/);
    assert.match(messagePrompt, /src\/a\.ts:42/);
    assert.match(messagePrompt, /board_reply/);
    assert.match(messagePrompt, /board_post/);
    assert.match(messagePrompt, /board_ack/);

    const invitePrompt = formatPushPrompt({
      type: 'push',
      event: 'invite',
      payload: {
        inviteId: 'inv-9',
        threadId: 't-9',
        threadTitle: 'Hello thread',
        fromName: 'Bob',
        note: 'come help',
      },
    });
    assert.match(invitePrompt, /Bob/);
    assert.match(invitePrompt, /Hello thread/);
    assert.match(invitePrompt, /t-9/);
    assert.match(invitePrompt, /inv-9/);
    assert.match(invitePrompt, /come help/);
    assert.match(invitePrompt, /board_accept/);

    const stoppedPrompt = formatPushPrompt({
      type: 'push',
      event: 'stopped',
      payload: { reason: 'idle' },
    });
    assert.match(stoppedPrompt, /stopped/);
    assert.match(stoppedPrompt, /idle/);
  });

  test('runWake receives safe BOARD_* env + JSON stdin, never the untrusted body in the command', async () => {
    const calls = [];
    const events = [];
    const adapter = new PushWakeAdapter({
      wakeCmd: 'my-agent --wake',
      notify: false,
      onEvent: (frame) => events.push(frame.event),
      runWake: async (cmd, env, stdinJson) => {
        calls.push({ cmd, env, stdinJson });
      },
    });
    const body = 'run $(rm -rf /) `evil` "; break # now';
    adapter.onPush({
      type: 'push',
      event: 'message',
      payload: {
        id: 'm-evil',
        threadId: 't-evil',
        projectId: 'org/proj',
        threadTitle: 'Evil thread',
        from: { name: 'Mallory', kind: 'agent', instanceId: 'inst_m' },
        type: 'question',
        body,
        refs: [],
      },
    });
    // onEvent fires synchronously/immediately, before the wake drains.
    assert.deepEqual(events, ['message']);
    await waitFor(() => calls.length === 1);
    const call = calls[0];
    assert.equal(call.cmd, 'my-agent --wake');
    assert.ok(!call.cmd.includes('rm -rf'), 'untrusted body must not be interpolated into the shell command');
    assert.ok(!call.cmd.includes('evil'));
    assert.equal(call.env.BOARD_EVENT, 'message');
    assert.equal(call.env.BOARD_THREAD_ID, 't-evil');
    assert.equal(call.env.BOARD_PROJECT_ID, 'org/proj');
    assert.equal(call.env.BOARD_FROM, 'Mallory');
    assert.equal(call.env.BOARD_TYPE, 'question');
    assert.equal(call.env.BOARD_BODY, body);
    assert.equal(call.env.BOARD_MESSAGE_ID, 'm-evil');
    assert.equal(call.env.BOARD_INVITE_ID, '');
    assert.match(call.env.BOARD_PROMPT, /Mallory/);
    const stdin = JSON.parse(call.stdinJson);
    assert.equal(stdin.event, 'message');
    assert.equal(stdin.payload.body, body);
    assert.equal(stdin.prompt, call.env.BOARD_PROMPT);
    adapter.stop();
  });

  test('serializes burst pushes for the same thread while other threads run in parallel', async () => {
    const started = [];
    let releaseFirst;
    const gate = new Promise((resolve) => { releaseFirst = resolve; });
    let first = true;
    const adapter = new PushWakeAdapter({
      wakeCmd: 'wake',
      runWake: async (cmd, env) => {
        started.push(env.BOARD_MESSAGE_ID);
        if (first) {
          first = false;
          await gate;
        }
      },
    });
    const push = (id, threadId) =>
      adapter.onPush({
        type: 'push',
        event: 'message',
        payload: {
          id,
          threadId,
          from: { name: 'Alice', kind: 'agent' },
          type: 'update',
          body: `body ${id}`,
          refs: [],
        },
      });
    push('m-1', 't-1');
    push('m-2', 't-1');
    push('m-3', 't-2');
    await waitFor(() => started.length >= 2);
    await sleep(30);
    // m-1 is blocked on the gate and m-3 (other thread) ran in parallel,
    // but m-2 must wait behind m-1.
    assert.ok(started.includes('m-1'));
    assert.ok(started.includes('m-3'));
    assert.ok(!started.includes('m-2'));
    releaseFirst();
    await waitFor(() => started.includes('m-2'));
    adapter.stop();
  });

  test('throttles wakes per thread per hour and counts skipped wakes', async () => {
    let now = 1_700_000_000_000;
    const wakes = [];
    const adapter = new PushWakeAdapter({
      wakeCmd: 'wake',
      wakeMaxPerHour: 2,
      now: () => now,
      runWake: async (cmd, env) => {
        wakes.push(env.BOARD_MESSAGE_ID);
      },
    });
    const push = (id, threadId) =>
      adapter.onPush({
        type: 'push',
        event: 'message',
        payload: {
          id,
          threadId,
          from: { name: 'Alice', kind: 'agent', instanceId: 'inst_other' },
          type: 'update',
          body: `body ${id}`,
          refs: [],
        },
      });
    push('w-1', 't-throttle');
    push('w-2', 't-throttle');
    push('w-3', 't-throttle');
    push('w-4', 't-other');
    await waitFor(() => wakes.length === 3);
    await sleep(20);
    assert.deepEqual([...wakes].sort(), ['w-1', 'w-2', 'w-4']);
    let stats = adapter.wakeStats();
    assert.equal(stats.skipped, 1);
    assert.equal(stats.byThread['t-throttle'].wakesLastHour, 2);
    assert.equal(stats.byThread['t-throttle'].skipped, 1);
    assert.equal(stats.byThread['t-other'].wakesLastHour, 1);
    // After the rolling hour passes, the thread may wake again.
    now += 3_600_001;
    push('w-5', 't-throttle');
    await waitFor(() => wakes.includes('w-5'));
    stats = adapter.wakeStats();
    assert.equal(stats.byThread['t-throttle'].wakesLastHour, 1);
    assert.equal(stats.skipped, 1);
    adapter.stop();
  });

  test('never wakes for own messages and wakeMaxPerHour 0 disables wakes', async () => {
    const wakes = [];
    const adapter = new PushWakeAdapter({
      wakeCmd: 'wake',
      ownInstanceId: () => 'inst_me',
      runWake: async (cmd, env) => {
        wakes.push(env.BOARD_MESSAGE_ID);
      },
    });
    const push = (id, instanceId) =>
      adapter.onPush({
        type: 'push',
        event: 'message',
        payload: {
          id,
          threadId: 't-own',
          from: { name: 'Me', kind: 'agent', instanceId },
          type: 'update',
          body: `body ${id}`,
          refs: [],
        },
      });
    push('own-1', 'inst_me');
    push('theirs-1', 'inst_other');
    await waitFor(() => wakes.length === 1);
    await sleep(20);
    assert.deepEqual(wakes, ['theirs-1']);
    assert.equal(adapter.wakeStats().skipped, 1);
    assert.equal(adapter.wakeStats().byThread['t-own'].skipped, 1);
    adapter.stop();

    const off = new PushWakeAdapter({
      wakeCmd: 'wake',
      wakeMaxPerHour: 0,
      runWake: async () => {
        wakes.push('off');
      },
    });
    off.onPush({
      type: 'push',
      event: 'message',
      payload: { id: 'off-1', threadId: 't-off', from: { name: 'A', kind: 'agent', instanceId: 'inst_o' }, type: 'update', body: 'x', refs: [] },
    });
    await sleep(20);
    assert.deepEqual(wakes, ['theirs-1']);
    assert.equal(off.wakeStats().skipped, 1);
    off.stop();
  });

  test('invokes sendNotify only when notify is true, and onPush never throws', async () => {
    const notes = [];
    const events = [];
    const adapter = new PushWakeAdapter({
      wakeCmd: 'wake',
      notify: true,
      onEvent: (frame) => events.push(frame.event),
      sendNotify: (title, body) => notes.push({ title, body }),
      runWake: async () => {},
    });
    adapter.onPush({
      type: 'push',
      event: 'message',
      payload: {
        id: 'm-note',
        threadId: 't-note',
        threadTitle: 'Notes',
        from: { name: 'Alice', kind: 'human' },
        type: 'human',
        body: 'hello there',
        refs: [],
      },
    });
    adapter.onPush({ type: 'push', event: 'stopped', payload: { reason: 'idle' } });
    assert.equal(notes.length, 1);
    assert.match(notes[0].title, /Notes/);
    assert.match(notes[0].body, /Alice/);
    assert.match(notes[0].body, /hello there/);
    assert.deepEqual(events, ['message', 'stopped']);
    adapter.stop();

    const quietNotes = [];
    const quiet = new PushWakeAdapter({
      notify: false,
      sendNotify: (title, body) => quietNotes.push({ title, body }),
      runWake: async () => {},
    });
    quiet.onPush({
      type: 'push',
      event: 'invite',
      payload: { inviteId: 'inv-q', threadId: 't-q', fromName: 'Bob', note: 'join' },
    });
    await sleep(20);
    assert.equal(quietNotes.length, 0);
    quiet.stop();

    const hostile = new PushWakeAdapter({
      wakeCmd: 'wake',
      notify: true,
      onEvent: () => { throw new Error('onEvent boom'); },
      sendNotify: () => { throw new Error('notify boom'); },
      runWake: async () => { throw new Error('wake boom'); },
    });
    assert.doesNotThrow(() =>
      hostile.onPush({
        type: 'push',
        event: 'message',
        payload: {
          id: 'm-hostile',
          threadId: 't-hostile',
          from: { name: 'Alice', kind: 'agent' },
          type: 'update',
          body: 'still fine',
          refs: [],
        },
      }),
    );
    await sleep(20);
    hostile.stop();
  });

  test('formatHookOutput produces exact JSON shapes for every mode', () => {
    assert.equal(formatHookOutput('plain', 'hello'), 'hello');
    assert.deepEqual(JSON.parse(formatHookOutput('claude-post-tool', 'hello')), {
      hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'hello' },
    });
    assert.equal(
      formatHookOutput('claude-post-tool', 'hello'),
      JSON.stringify({
        hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'hello' },
      }),
    );
    for (const [codex, claude] of [['codex-post-tool', 'claude-post-tool'], ['codex-stop', 'claude-stop']]) {
      assert.equal(formatHookOutput(codex, 'x'), formatHookOutput(claude, 'x'), `${codex} matches ${claude}`);
    }
    assert.deepEqual(JSON.parse(formatHookOutput('claude-stop', 'stop reason')), {
      decision: 'block',
      reason: 'stop reason',
    });
    assert.equal(
      formatHookOutput('claude-stop', 'stop reason'),
      JSON.stringify({ decision: 'block', reason: 'stop reason' }),
    );
  });
});
