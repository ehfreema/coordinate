import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { BoardService, createLocalTransport } from '../dist/core/board.js';
import { loadServerConfig } from '../dist/config.js';
import { LoopGuard } from '../dist/core/loopguard.js';
import {
  openStore,
  upsertProject,
  issuePeer,
  createWorkspace,
  findWorkspaceByInviteCodeHash,
  getWorkspace,
} from '../dist/db/store.js';
import { BoardDiscord } from '../dist/discord/client.js';
import { chunkMessage } from '../dist/discord/webhook.js';
import {
  AuthRateLimiter,
  generatePeerSecret,
  hashPeerSecret,
  verifyPeerSecret,
} from '../dist/net/auth.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeConfig(overrides = {}) {
  return {
    discordToken: 'test-token',
    guildId: 'guild-1',
    discordEnabled: true,
    publicRelay: false,
    projectForums: new Map([['proj1', 'forum-1']]),
    humanRole: 'employee',
    host: '127.0.0.1',
    port: 0,
    dbPath: ':memory:',
    idleTimeoutMs: 60_000,
    maxSessionMs: 60_000,
    loopGuardLimit: 6,
    redeliveryMs: 40,
    authRateLimitMax: 3,
    authRateLimitWindowMs: 10_000,
    ...overrides,
  };
}

function makeMockTransport() {
  let counter = 0;
  const transport = {
    createdPosts: [],
    posts: [],
    reactions: [],
    statusChanges: [],
    fetchedUrls: [],
    archivedThreads: [],
    deletedThreads: [],
    deleteResult: { deleted: true, alreadyGone: false },
    deleteError: null,
    allowHuman: true,
    fetchResult: undefined,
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
    async archiveThread(params) {
      transport.archivedThreads.push(params);
    },
    async deleteThread(params) {
      transport.deletedThreads.push(params);
      if (transport.deleteError) throw transport.deleteError;
      return transport.deleteResult;
    },
  };
  return transport;
}

function makeHarness(configOverrides = {}) {
  const store = openStore(':memory:');
  upsertProject(store, 'proj1', 'forum-1');
  const config = makeConfig(configOverrides);
  // Not started: the mock transport replaces every Discord call.
  const discord = new BoardDiscord(config, store);
  const transport = makeMockTransport();
  const board = new BoardService(config, store, discord, transport);
  return { store, config, discord, transport, board };
}

async function withHarness(configOverrides, fn) {
  const h = makeHarness(configOverrides);
  try {
    await fn(h);
  } finally {
    try {
      h.store.close();
    } catch {
      // already closed
    }
  }
}

function addSession(h, overrides = {}) {
  const {
    instanceId = 'inst_a',
    sessionId = 'ses_a',
    owner = 'owner-1',
    displayName = instanceId,
    roles = [],
    projectId = 'proj1',
  } = overrides;
  issuePeer(h.store, instanceId, owner, displayName, hashPeerSecret(`secret-${instanceId}`));
  const conn = {
    instanceId,
    sessionId,
    projectId,
    branch: 'main',
    headCommit: 'abc123',
    roles: [...roles],
    socket: undefined,
    sent: [],
    send(frame) {
      this.sent.push(frame);
    },
  };
  h.board.onConnect(conn);
  return conn;
}

function sessionRow(store, sessionId) {
  return store.prepare('SELECT * FROM sessions WHERE session_id = ?').get(sessionId);
}

function auditRows(store, action) {
  return store
    .prepare('SELECT * FROM audit WHERE action = ? ORDER BY id ASC')
    .all(action);
}

function makeDiscordMessage(overrides = {}) {
  const {
    id = 'dm-1',
    content = 'hello',
    authorId = 'user-1',
    username = 'Alice',
    threadId = 'thread-1',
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

function insertRawMessage(board, { id, threadId = 'thread-x', kind = 'agent', authorId = 'inst_a' }) {
  board.insertMessage({
    discordMessageId: id,
    threadId,
    authorKind: kind,
    authorId,
    authorName: authorId,
    type: kind === 'human' ? 'human' : 'update',
    to: 'all',
    body: id,
    refs: [],
    replyNeeded: false,
    replyTo: null,
    attachments: [],
    envelopeVersion: 1,
  });
}

// --------------------------------------------------------------------- auth

describe('AuthRateLimiter', () => {
  test('blocks after maxAttempts failures', () => {
    const limiter = new AuthRateLimiter(3, 1_000);
    const t0 = 1_000_000;
    assert.equal(limiter.isLimited('ip-1', t0), false);
    limiter.recordFailure('ip-1', t0);
    limiter.recordFailure('ip-1', t0);
    assert.equal(limiter.isLimited('ip-1', t0), false);
    limiter.recordFailure('ip-1', t0);
    assert.equal(limiter.isLimited('ip-1', t0), true);
    // A different key is unaffected.
    assert.equal(limiter.isLimited('ip-2', t0), false);
  });

  test('reset() clears the limit immediately', () => {
    const limiter = new AuthRateLimiter(2, 60_000);
    limiter.recordFailure('ip-1');
    limiter.recordFailure('ip-1');
    assert.equal(limiter.isLimited('ip-1'), true);
    limiter.reset('ip-1');
    assert.equal(limiter.isLimited('ip-1'), false);
    limiter.recordFailure('ip-1');
    assert.equal(limiter.isLimited('ip-1'), false);
  });

  test('failures expire after windowMs', () => {
    const limiter = new AuthRateLimiter(2, 1_000);
    const t0 = 2_000_000;
    limiter.recordFailure('ip-1', t0);
    limiter.recordFailure('ip-1', t0);
    assert.equal(limiter.isLimited('ip-1', t0 + 999), true);
    assert.equal(limiter.isLimited('ip-1', t0 + 1_001), false);
  });
});

describe('peer secrets', () => {
  test('generatePeerSecret returns distinct base64url secrets', () => {
    const a = generatePeerSecret();
    const b = generatePeerSecret();
    assert.equal(typeof a, 'string');
    assert.match(a, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(a, b);
  });

  test('hashPeerSecret is deterministic sha256 hex', () => {
    const secret = generatePeerSecret();
    const hash = hashPeerSecret(secret);
    assert.match(hash, /^[0-9a-f]{64}$/);
    assert.equal(hashPeerSecret(secret), hash);
    assert.notEqual(hashPeerSecret('other-secret'), hash);
  });

  test('verifyPeerSecret accepts the matching secret and rejects others', () => {
    const secret = generatePeerSecret();
    const hash = hashPeerSecret(secret);
    assert.equal(verifyPeerSecret(secret, hash), true);
    assert.equal(verifyPeerSecret('wrong-secret', hash), false);
    assert.equal(verifyPeerSecret(secret, hashPeerSecret(generatePeerSecret())), false);
    assert.equal(verifyPeerSecret('', hash), false);
  });
});

// ----------------------------------------------------------------- chunking

describe('chunkMessage', () => {
  test('returns a single chunk when text fits', () => {
    assert.deepEqual(chunkMessage('hello'), ['hello']);
    const exact = 'x'.repeat(2000);
    assert.deepEqual(chunkMessage(exact), [exact]);
  });

  test('splits long text on newlines, keeping every chunk within maxLen', () => {
    const line = 'a'.repeat(100);
    const text = Array.from({ length: 30 }, () => line).join('\n');
    const chunks = chunkMessage(text);
    assert.ok(chunks.length > 1);
    for (const chunk of chunks) {
      assert.ok(chunk.length > 0, 'no empty chunks');
      assert.ok(chunk.length <= 2000, `chunk too long: ${chunk.length}`);
    }
    // Newline splits reconstruct the original text.
    assert.equal(chunks.join('\n'), text);
  });

  test('prefers the last newline over a later space in the window', () => {
    const text = 'ab\ncdefghij klmnop';
    const chunks = chunkMessage(text, 12);
    assert.equal(chunks[0], 'ab');
    for (const chunk of chunks) {
      assert.ok(chunk.length > 0);
      assert.ok(chunk.length <= 12);
    }
  });

  test('splits on spaces when there is no newline in the window', () => {
    const text = Array.from({ length: 20 }, () => 'word').join(' ');
    const chunks = chunkMessage(text, 20);
    assert.ok(chunks.length > 1);
    for (const chunk of chunks) {
      assert.ok(chunk.length > 0 && chunk.length <= 20);
      assert.ok(!chunk.startsWith(' '), 'chunks must not start with the delimiter');
    }
    assert.equal(chunks.join(' '), text);
  });

  test('hard-cuts when there is no delimiter in the window', () => {
    const text = 'x'.repeat(250);
    const chunks = chunkMessage(text, 100);
    assert.deepEqual(
      chunks.map((c) => c.length),
      [100, 100, 50],
    );
    assert.equal(chunks.join(''), text);

    const big = chunkMessage('x'.repeat(4500));
    assert.deepEqual(
      big.map((c) => c.length),
      [2000, 2000, 500],
    );
  });
});

// ---------------------------------------------------------------- loop guard

describe('LoopGuard', () => {
  test('trips at 6 consecutive agent messages; a human message resets it', () =>
    withHarness({}, async (h) => {
      const guard = new LoopGuard(h.store, 6);
      for (let i = 1; i <= 5; i += 1) {
        insertRawMessage(h.board, { id: `agent-${i}` });
      }
      assert.equal(guard.consecutiveAgentCount('thread-x'), 5);
      assert.equal(guard.isTripped('thread-x'), false);
      assert.deepEqual(guard.checkAfterAgentPost('thread-x'), { tripped: false, count: 5 });

      insertRawMessage(h.board, { id: 'agent-6' });
      assert.equal(guard.consecutiveAgentCount('thread-x'), 6);
      assert.equal(guard.isTripped('thread-x'), true);
      assert.deepEqual(guard.checkAfterAgentPost('thread-x'), { tripped: true, count: 6 });

      insertRawMessage(h.board, { id: 'human-1', kind: 'human', authorId: 'owner-1' });
      assert.equal(guard.consecutiveAgentCount('thread-x'), 0);
      assert.equal(guard.isTripped('thread-x'), false);

      insertRawMessage(h.board, { id: 'agent-7' });
      assert.equal(guard.consecutiveAgentCount('thread-x'), 1);

      // Other threads are counted independently.
      assert.equal(guard.consecutiveAgentCount('thread-y'), 0);
    }));
});

// ------------------------------------------------------------- BoardService

describe('BoardService envelopes', () => {
  test('rejects invalid envelopes and audits envelope:rejected', () =>
    withHarness({}, async (h) => {
      const connA = addSession(h);
      await assert.rejects(
        () => h.board.post(connA, { type: 'bogus', body: 'hi' }),
        /invalid type/,
      );
      await assert.rejects(
        () => h.board.post(connA, { type: 'update', to: 'role:', body: 'hi' }),
        /invalid to/,
      );
      await assert.rejects(
        () => h.board.post(connA, { type: 'update', body: 'hi', envelopeVersion: 99 }),
        /envelopeVersion/,
      );
      const rows = auditRows(h.store, 'envelope:rejected');
      assert.equal(rows.length, 3);
      const messages = h.store.prepare('SELECT COUNT(*) AS c FROM messages').get();
      assert.equal(messages.c, 0);
    }));
});

describe('BoardService post / reply / post_file', () => {
  test('post creates a new forum thread, then posts into the existing thread', () =>
    withHarness({}, async (h) => {
      const connA = addSession(h, { displayName: 'Alice' });
      const created = await h.board.post(connA, {
        type: 'question',
        title: 'First thread',
        body: 'hello board',
        tags: ['art'],
      });
      assert.equal(h.transport.createdPosts.length, 1);
      assert.equal(h.transport.createdPosts[0].title, 'First thread');
      assert.equal(h.transport.createdPosts[0].projectId, 'proj1');
      assert.equal(h.transport.createdPosts[0].forumChannelId, 'forum-1');
      assert.equal(h.transport.createdPosts[0].body, '**[question]** hello board');
      assert.deepEqual(h.transport.createdPosts[0].tags, ['art']);
      assert.equal(created.threadId, h.transport.createdPosts[0].threadId);
      assert.equal(created.messageId, h.transport.createdPosts[0].messageId);

      const threadRow = h.board.thread(created.threadId);
      assert.equal(threadRow.title, 'First thread');
      assert.equal(threadRow.status, 'working');

      const second = await h.board.post(connA, {
        threadId: created.threadId,
        type: 'update',
        body: 'second message',
      });
      assert.equal(h.transport.createdPosts.length, 1, 'no second forum post created');
      assert.equal(h.transport.posts.length, 1);
      assert.equal(h.transport.posts[0].threadId, created.threadId);
      assert.equal(h.transport.posts[0].body, '**[update]** second message');
      assert.equal(second.threadId, created.threadId);
      assert.notEqual(second.messageId, created.messageId);
    }));

  test('reply posts a quoted reply and records a ✅ reaction', () =>
    withHarness({}, async (h) => {
      const connA = addSession(h, { displayName: 'Alice' });
      const connB = addSession(h, {
        instanceId: 'inst_b',
        sessionId: 'ses_b',
        owner: 'owner-2',
        displayName: 'Bob',
      });
      const created = await h.board.post(connA, {
        type: 'question',
        title: 'Please look',
        body: 'please look at this',
      });
      h.board.join(connB, { threadId: created.threadId });

      const replied = await h.board.reply(connB, {
        messageId: created.messageId,
        body: 'looking now',
      });
      assert.equal(replied.threadId, created.threadId);
      const lastPost = h.transport.posts.at(-1);
      assert.equal(lastPost.threadId, created.threadId);
      assert.ok(
        lastPost.body.startsWith('> _reply to Alice_\n'),
        `expected quoted reply, got: ${lastPost.body}`,
      );
      assert.ok(lastPost.body.includes('**[update]** looking now'));
      assert.deepEqual(h.transport.reactions, [
        { threadId: created.threadId, messageId: created.messageId, emoji: '✅' },
      ]);
    }));

  test('post_file decodes base64, passes exact bytes and stores metadata', () =>
    withHarness({}, async (h) => {
      const connA = addSession(h, { displayName: 'Alice' });
      const created = await h.board.post(connA, {
        type: 'update',
        title: 'Screenshots',
        body: 'thread for files',
      });
      const bytes = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5,
      ]);
      const res = await h.board.postFile(connA, {
        threadId: created.threadId,
        filename: 'shot.png',
        mimeType: 'image/png',
        dataBase64: bytes.toString('base64'),
        caption: 'see screenshot',
      });
      assert.equal(res.threadId, created.threadId);
      const lastPost = h.transport.posts.at(-1);
      assert.equal(lastPost.files.length, 1);
      assert.equal(lastPost.files[0].name, 'shot.png');
      assert.ok(Buffer.isBuffer(lastPost.files[0].attachment));
      assert.deepEqual(lastPost.files[0].attachment, bytes);

      const row = h.store
        .prepare('SELECT attachments FROM messages WHERE discord_message_id = ?')
        .get(res.messageId);
      const attachments = JSON.parse(row.attachments);
      assert.deepEqual(attachments, [
        { name: 'shot.png', mimeType: 'image/png', size: bytes.length },
      ]);
    }));
});

describe('BoardService wait / ack / redelivery', () => {
  test('wait times out cleanly when nothing arrives', () =>
    withHarness({}, async (h) => {
      const connA = addSession(h);
      const connB = addSession(h, { instanceId: 'inst_b', sessionId: 'ses_b', owner: 'owner-2' });
      const created = await h.board.post(connA, {
        type: 'update',
        title: 'Quiet thread',
        body: 'seed',
      });
      h.board.join(connB, { threadId: created.threadId });
      const res = await h.board.wait(connB, { timeoutSeconds: 1 });
      assert.equal(res.status, 'timeout');
      assert.match(res.next, /board_wait/);
    }));

  test('wait delivers a message, ack consumes it, double-ack throws', () =>
    withHarness({}, async (h) => {
      const connA = addSession(h, { displayName: 'Alice' });
      const connB = addSession(h, { instanceId: 'inst_b', sessionId: 'ses_b', owner: 'owner-2' });
      const created = await h.board.post(connA, {
        type: 'question',
        title: 'Delivery',
        body: 'first',
      });
      h.board.join(connB, { threadId: created.threadId });
      const posted = await h.board.post(connA, {
        threadId: created.threadId,
        type: 'update',
        body: 'for you',
      });

      const waited = await h.board.wait(connB, { timeoutSeconds: 1 });
      assert.equal(waited.status, 'message');
      assert.equal(waited.message.id, posted.messageId);
      assert.equal(waited.message.threadId, created.threadId);
      assert.equal(waited.message.body, 'for you');
      assert.equal(waited.message.type, 'update');
      assert.equal(waited.message.from.kind, 'agent');
      assert.equal(waited.message.from.instanceId, 'inst_a');

      assert.deepEqual(h.board.ack(connB, { messageId: posted.messageId }), { ok: true });
      assert.throws(() => h.board.ack(connB, { messageId: posted.messageId }), /no delivered message/);

      const inbox = await h.board.inbox(connB);
      assert.deepEqual(inbox.messages, []);
    }));

  test('unacked messages are redelivered after redeliveryMs', () =>
    withHarness({}, async (h) => {
      const connA = addSession(h, { displayName: 'Alice' });
      const connB = addSession(h, { instanceId: 'inst_b', sessionId: 'ses_b', owner: 'owner-2' });
      const created = await h.board.post(connA, {
        type: 'update',
        title: 'Redelivery',
        body: 'seed',
      });
      h.board.join(connB, { threadId: created.threadId });
      const posted = await h.board.post(connA, {
        threadId: created.threadId,
        type: 'update',
        body: 'redeliver me',
      });

      const first = await h.board.wait(connB, { timeoutSeconds: 1 });
      assert.equal(first.status, 'message');
      assert.equal(first.message.id, posted.messageId);

      // Immediately afterwards the delivery is still inside the redelivery window.
      const immediate = await h.board.inbox(connB);
      assert.deepEqual(immediate.messages, []);

      await sleep(50);
      const second = await h.board.wait(connB, { timeoutSeconds: 1 });
      assert.equal(second.status, 'message');
      assert.equal(second.message.id, posted.messageId);

      h.board.ack(connB, { messageId: posted.messageId });
      await sleep(50);
      const afterAck = await h.board.inbox(connB);
      assert.deepEqual(afterAck.messages, []);
    }));

  test('leave then re-join receives subsequent messages (regression)', () =>
    withHarness({}, async (h) => {
      const connA = addSession(h, { displayName: 'Alice' });
      const connB = addSession(h, { instanceId: 'inst_b', sessionId: 'ses_b', owner: 'owner-2' });
      const created = await h.board.post(connA, {
        type: 'update',
        title: 'Coming and going',
        body: 'seed',
      });
      const threadId = created.threadId;
      h.board.join(connB, { threadId });

      const m1 = await h.board.post(connA, { threadId, type: 'update', body: 'first' });
      const w1 = await h.board.wait(connB, { timeoutSeconds: 1 });
      assert.equal(w1.status, 'message');
      assert.equal(w1.message.id, m1.messageId);
      h.board.ack(connB, { messageId: m1.messageId });

      await h.board.leave(connB, { threadId });
      const m2 = await h.board.post(connA, { threadId, type: 'update', body: 'while away' });
      const awayInbox = await h.board.inbox(connB);
      assert.deepEqual(
        awayInbox.messages.map((m) => m.id),
        [],
        'messages posted while away must not be delivered',
      );
      assert.ok(!awayInbox.messages.some((m) => m.id === m2.messageId));

      h.board.join(connB, { threadId });
      const m3 = await h.board.post(connA, { threadId, type: 'update', body: 'welcome back' });
      const w3 = await h.board.wait(connB, { timeoutSeconds: 1 });
      assert.equal(w3.status, 'message');
      assert.equal(w3.message.id, m3.messageId);
      assert.equal(w3.message.body, 'welcome back');
    }));
});

describe('BoardService addressing', () => {
  test('to: all, a specific instance, and role:<name> route correctly', () =>
    withHarness({}, async (h) => {
      const connA = addSession(h, { displayName: 'Alice' });
      const connB = addSession(h, {
        instanceId: 'inst_b',
        sessionId: 'ses_b',
        owner: 'owner-2',
        displayName: 'Bob',
        roles: ['art'],
      });
      const connC = addSession(h, {
        instanceId: 'inst_c',
        sessionId: 'ses_c',
        owner: 'owner-3',
        displayName: 'Cara',
        roles: ['dev'],
      });
      const created = await h.board.post(connA, {
        type: 'update',
        title: 'Addressing',
        body: 'seed',
      });
      const threadId = created.threadId;
      h.board.join(connB, { threadId });
      h.board.join(connC, { threadId });

      await h.board.post(connA, { threadId, type: 'update', body: 'to all', to: 'all' });
      await h.board.post(connA, {
        threadId,
        type: 'update',
        body: 'to b only',
        to: connB.instanceId,
      });
      await h.board.post(connA, { threadId, type: 'update', body: 'to art', to: 'role:art' });

      const inboxB = await h.board.inbox(connB);
      assert.deepEqual(
        inboxB.messages.map((m) => m.body),
        ['to all', 'to b only', 'to art'],
      );
      const inboxC = await h.board.inbox(connC);
      assert.deepEqual(
        inboxC.messages.map((m) => m.body),
        ['to all'],
      );
      const inboxA = await h.board.inbox(connA);
      assert.deepEqual(inboxA.messages, [], 'the author never receives its own posts');
    }));
});

describe('BoardService stop states', () => {
  test('handleSlashStop stops the active sessions in the thread', () =>
    withHarness({}, async (h) => {
      const connA = addSession(h, { displayName: 'Alice' });
      const connB = addSession(h, { instanceId: 'inst_b', sessionId: 'ses_b', owner: 'owner-2' });
      const created = await h.board.post(connA, {
        type: 'update',
        title: 'Stop me',
        body: 'seed',
      });
      h.board.join(connB, { threadId: created.threadId });

      const reply = h.board.handleSlashStop('owner-1', created.threadId);
      assert.match(reply, /Stopped 2 session\(s\)/);
      assert.ok(reply.includes(connA.sessionId));
      assert.ok(reply.includes(connB.sessionId));
      for (const conn of [connA, connB]) {
        const row = sessionRow(h.store, conn.sessionId);
        assert.equal(row.state, 'stopped');
        assert.equal(row.stop_reason, 'stop');
      }

      const waited = await h.board.wait(connA, { timeoutSeconds: 1 });
      assert.equal(waited.status, 'stopped');
      assert.equal(waited.reason, 'stop');
    }));

  test('owner "stop" / "done" via onDiscordMessage stops only that owner\'s session and reacts 🛑', async () => {
    for (const word of ['stop', 'done']) {
      await withHarness({}, async (h) => {
        const connA = addSession(h, {
          displayName: 'Alice',
          owner: 'owner-a',
        });
        const connB = addSession(h, {
          instanceId: 'inst_b',
          sessionId: 'ses_b',
          owner: 'owner-b',
          displayName: 'Bob',
        });
        const created = await h.board.post(connA, {
          type: 'update',
          title: 'Owner stop',
          body: 'seed',
        });
        h.board.join(connB, { threadId: created.threadId });

        const message = makeDiscordMessage({
          id: `dm-${word}`,
          content: word,
          authorId: 'owner-a',
          username: 'AliceOwner',
          threadId: created.threadId,
        });
        await h.board.onDiscordMessage(message);

        const rowA = sessionRow(h.store, connA.sessionId);
        assert.equal(rowA.state, 'stopped', `"${word}" must stop its owner's session`);
        assert.equal(rowA.stop_reason, 'stop');
        const rowB = sessionRow(h.store, connB.sessionId);
        assert.equal(rowB.state, 'active', `"${word}" must not stop another owner's session`);
        assert.deepEqual(h.transport.reactions, [
          { threadId: created.threadId, messageId: `dm-${word}`, emoji: '🛑' },
        ]);
      });
    }
  });

  test('idle cutoff stops a stale session', () =>
    withHarness({ idleTimeoutMs: 60, maxSessionMs: 60_000 }, async (h) => {
      const connA = addSession(h);
      h.store
        .prepare('UPDATE sessions SET last_activity_at = ? WHERE session_id = ?')
        .run(Date.now() - 1_000, connA.sessionId);
      const res = await h.board.wait(connA, { timeoutSeconds: 5 });
      assert.equal(res.status, 'stopped');
      assert.equal(res.reason, 'idle');
      assert.equal(sessionRow(h.store, connA.sessionId).stop_reason, 'idle');
    }));

  test('max_duration cutoff stops a long-lived session', () =>
    withHarness({ idleTimeoutMs: 60_000, maxSessionMs: 80 }, async (h) => {
      const connA = addSession(h);
      const now = Date.now();
      h.store
        .prepare('UPDATE sessions SET created_at = ?, last_activity_at = ? WHERE session_id = ?')
        .run(now - 500, now, connA.sessionId);
      const res = await h.board.wait(connA, { timeoutSeconds: 5 });
      assert.equal(res.status, 'stopped');
      assert.equal(res.reason, 'max_duration');
      assert.equal(sessionRow(h.store, connA.sessionId).stop_reason, 'max_duration');
    }));

  test('loop_guard trips at 6 consecutive agent messages and does not deliver the 6th', () =>
    withHarness({}, async (h) => {
      const connA = addSession(h, { displayName: 'Alice' });
      const connB = addSession(h, { instanceId: 'inst_b', sessionId: 'ses_b', owner: 'owner-2' });
      // The creation post is the 1st consecutive agent message in the thread.
      const created = await h.board.post(connA, {
        type: 'update',
        title: 'Loop guard',
        body: 'seed',
      });
      const threadId = created.threadId;
      h.board.join(connB, { threadId });

      for (let i = 1; i <= 4; i += 1) {
        await h.board.post(connA, { threadId, type: 'update', body: `agent-${i}` });
      }
      // This is the 6th consecutive agent message: it trips the guard.
      await h.board.post(connA, { threadId, type: 'update', body: 'agent-5-trigger' });

      for (const conn of [connA, connB]) {
        const row = sessionRow(h.store, conn.sessionId);
        assert.equal(row.state, 'stopped');
        assert.equal(row.stop_reason, 'loop_guard');
      }
      assert.equal(auditRows(h.store, 'loop_guard:tripped').length, 1);

      const inboxB = await h.board.inbox(connB);
      assert.deepEqual(
        inboxB.messages.map((m) => m.body),
        ['agent-1', 'agent-2', 'agent-3', 'agent-4'],
        'the tripping 6th message must not be delivered to other agents',
      );

      // A human posting in the thread revives loop_guard-paused sessions and delivers the reply.
      await h.board.onDiscordMessage(
        makeDiscordMessage({
          id: 'dm-human-revive',
          content: 'human breaks the loop',
          authorId: 'owner-1',
          username: 'AliceOwner',
          threadId,
        }),
      );
      for (const conn of [connA, connB]) {
        const row = sessionRow(h.store, conn.sessionId);
        assert.equal(row.state, 'active');
        assert.equal(row.stop_reason, null);
      }
      const nextA = await h.board.inbox(connA);
      assert.deepEqual(nextA.messages.map((m) => m.body), ['human breaks the loop']);
      const nextB = await h.board.inbox(connB);
      assert.deepEqual(nextB.messages.map((m) => m.body), ['human breaks the loop']);
    }));

  test('single-agent status updates do not trip loop_guard and still receive human replies', () =>
    withHarness({}, async (h) => {
      const connA = addSession(h, { displayName: 'Solo', owner: 'owner-1' });
      const created = await h.board.post(connA, {
        type: 'update',
        title: 'Solo progress',
        body: 'batch 0',
      });
      for (let i = 1; i <= 7; i += 1) {
        await h.board.post(connA, {
          threadId: created.threadId,
          type: 'update',
          body: `batch ${i}`,
        });
      }
      const row = sessionRow(h.store, connA.sessionId);
      assert.equal(row.state, 'active');
      assert.equal(row.stop_reason, null);
      assert.equal(auditRows(h.store, 'loop_guard:tripped').length, 0);

      await h.board.onDiscordMessage(
        makeDiscordMessage({
          id: 'dm-solo-human',
          content: 'looks off, fix it',
          authorId: 'owner-1',
          username: 'Owner',
          threadId: created.threadId,
        }),
      );
      const inboxA = await h.board.inbox(connA);
      assert.deepEqual(inboxA.messages.map((m) => m.body), ['looks off, fix it']);
    }));
});

describe('BoardService inbound human messages', () => {
  test('a human message in a registered thread is delivered and reacted 👀', () =>
    withHarness({}, async (h) => {
      const connA = addSession(h, { displayName: 'Alice', owner: 'owner-a' });
      const connB = addSession(h, {
        instanceId: 'inst_b',
        sessionId: 'ses_b',
        owner: 'owner-b',
        displayName: 'Bob',
      });
      const created = await h.board.post(connA, {
        type: 'update',
        title: 'Humans',
        body: 'seed',
      });
      h.board.join(connB, { threadId: created.threadId });

      await h.board.onDiscordMessage(
        makeDiscordMessage({
          id: 'dm-human-1',
          content: 'hi there',
          authorId: 'owner-a',
          username: 'AliceOwner',
          threadId: created.threadId,
        }),
      );
      assert.deepEqual(h.transport.reactions, [
        { threadId: created.threadId, messageId: 'dm-human-1', emoji: '👀' },
      ]);

      const waited = await h.board.wait(connB, { timeoutSeconds: 1 });
      assert.equal(waited.status, 'message');
      assert.equal(waited.message.body, 'hi there');
      assert.equal(waited.message.type, 'human');
      assert.equal(waited.message.from.kind, 'human');
      assert.equal(waited.message.from.isOwner, false);
    }));
});

describe('BoardService invites', () => {
  test('pendingInvites appear on status, threads and wait; accept joins, decline clears', () =>
    withHarness({}, async (h) => {
      const connA = addSession(h, { displayName: 'Alice', owner: 'owner-a' });
      const connB = addSession(h, {
        instanceId: 'inst_b',
        sessionId: 'ses_b',
        owner: 'owner-b',
        displayName: 'Bob',
      });

      const created = await h.board.post(connA, {
        type: 'update',
        title: 'Invite thread',
        body: 'seed',
      });
      const threadId = created.threadId;

      const inviteRes = await h.board.handleRpc(connA, {
        method: 'invite',
        params: { threadId, note: 'join us', to: 'inst_b' },
      });
      assert.equal(inviteRes.invites.length, 1);
      assert.equal(inviteRes.invites[0].toSessionId, connB.sessionId);
      const inviteId = inviteRes.invites[0].inviteId;
      assert.ok(inviteId);

      const statusB = await h.board.handleRpc(connB, { method: 'status', params: {} });
      assert.equal(statusB.pendingInvites.length, 1);
      assert.equal(statusB.pendingInvites[0].inviteId, inviteId);
      assert.equal(statusB.pendingInvites[0].threadId, threadId);
      assert.equal(statusB.pendingInvites[0].threadTitle, 'Invite thread');
      assert.equal(statusB.pendingInvites[0].note, 'join us');

      const threadsB = await h.board.handleRpc(connB, { method: 'threads', params: {} });
      assert.deepEqual(
        threadsB.pendingInvites.map((i) => i.inviteId),
        [inviteId],
      );

      const waitedB = await h.board.handleRpc(connB, {
        method: 'wait',
        params: { timeoutSeconds: 1 },
      });
      assert.equal(waitedB.status, 'timeout');
      assert.deepEqual(
        waitedB.pendingInvites.map((i) => i.inviteId),
        [inviteId],
      );

      const accepted = await h.board.handleRpc(connB, {
        method: 'accept',
        params: { inviteId },
      });
      assert.equal(accepted.ok, true);
      assert.equal(accepted.threadId, threadId);
      assert.deepEqual(accepted.pendingInvites, []);

      const statusAfterAccept = await h.board.handleRpc(connB, { method: 'status', params: {} });
      assert.deepEqual(statusAfterAccept.pendingInvites, []);
      assert.ok(statusAfterAccept.threads.some((t) => t.threadId === threadId));

      // Decline path on a second thread.
      const created2 = await h.board.post(connA, {
        type: 'update',
        title: 'Second invite',
        body: 'seed two',
      });
      const invite2Res = await h.board.handleRpc(connA, {
        method: 'invite',
        params: { threadId: created2.threadId, note: 'another', to: 'inst_b' },
      });
      assert.equal(invite2Res.invites.length, 1);
      const inviteId2 = invite2Res.invites[0].inviteId;

      const declined = await h.board.handleRpc(connB, {
        method: 'decline',
        params: { inviteId: inviteId2 },
      });
      assert.equal(declined.ok, true);
      assert.deepEqual(declined.pendingInvites, []);

      const statusAfterDecline = await h.board.handleRpc(connB, { method: 'status', params: {} });
      assert.deepEqual(statusAfterDecline.pendingInvites, []);
      assert.ok(!statusAfterDecline.threads.some((t) => t.threadId === created2.threadId));
    }));
});

describe('BoardService claims', () => {
  test('first writer wins, held for others, release and expiry free the claim', () =>
    withHarness({}, async (h) => {
      const connA = addSession(h, { displayName: 'Alice', owner: 'owner-a' });
      const connB = addSession(h, {
        instanceId: 'inst_b',
        sessionId: 'ses_b',
        owner: 'owner-b',
        displayName: 'Bob',
      });

      const first = await h.board.handleRpc(connA, {
        method: 'claim',
        params: { resource: 'src/hero.ts' },
      });
      assert.equal(first.status, 'claimed');
      assert.equal(first.resource, 'src/hero.ts');
      assert.ok(first.expiresAt > Date.now());

      const second = await h.board.handleRpc(connB, {
        method: 'claim',
        params: { resource: 'src/hero.ts' },
      });
      assert.equal(second.status, 'queued');
      assert.equal(second.resource, 'src/hero.ts');
      assert.equal(second.position, 1);
      assert.deepEqual(second.aheadOfYou, []);
      assert.equal(second.by, 'Alice');
      assert.equal(second.instanceId, 'inst_a');
      assert.equal(second.sessionId, connA.sessionId);
      assert.ok(second.expiresAt > Date.now());

      // The holder re-claiming keeps the claim.
      const again = await h.board.handleRpc(connA, {
        method: 'claim',
        params: { resource: 'src/hero.ts' },
      });
      assert.equal(again.status, 'claimed');

      // TTL expiry (row expired directly) lets the second session acquire it.
      h.store
        .prepare('UPDATE claims SET expires_at = ? WHERE resource = ?')
        .run(Date.now() - 1_000, 'src/hero.ts');
      const afterExpiry = await h.board.handleRpc(connB, {
        method: 'claim',
        params: { resource: 'src/hero.ts' },
      });
      assert.equal(afterExpiry.status, 'claimed');

      // A non-holder cannot release; the holder can, freeing it for the next session.
      const releaseByNonHolder = await h.board.handleRpc(connA, {
        method: 'release',
        params: { resource: 'src/hero.ts' },
      });
      assert.equal(releaseByNonHolder.released, false);
      const releaseByHolder = await h.board.handleRpc(connB, {
        method: 'release',
        params: { resource: 'src/hero.ts' },
      });
      assert.equal(releaseByHolder.ok, true);
      assert.equal(releaseByHolder.released, true);

      const reclaimed = await h.board.handleRpc(connA, {
        method: 'claim',
        params: { resource: 'src/hero.ts' },
      });
      assert.equal(reclaimed.status, 'claimed');
    }));

  test('release frees a claim so a second session can acquire it', () =>
    withHarness({}, async (h) => {
      const connA = addSession(h, { displayName: 'Alice', owner: 'owner-a' });
      const connB = addSession(h, {
        instanceId: 'inst_b',
        sessionId: 'ses_b',
        owner: 'owner-b',
        displayName: 'Bob',
      });
      const claimed = await h.board.claim(connA, { resource: 'port-4320' });
      assert.equal(claimed.status, 'claimed');
      const held = await h.board.claim(connB, { resource: 'port-4320' });
      assert.equal(held.status, 'queued');
      assert.equal(held.position, 1);

      const released = await h.board.release(connA, { resource: 'port-4320' });
      assert.equal(released.ok, true);
      assert.equal(released.released, true);
      // Release granted B (front waiter) automatically; B's re-claim refreshes.
      assert.equal(released.granted.sessionId, connB.sessionId);

      const acquired = await h.board.claim(connB, { resource: 'port-4320' });
      assert.equal(acquired.status, 'claimed');
    }));

  test('wait queue is FIFO, idempotent, visible in status, and grants on release with a push', () =>
    withHarness({}, async (h) => {
      const connA = addSession(h, { displayName: 'Alice', owner: 'owner-a' });
      const connB = addSession(h, {
        instanceId: 'inst_b',
        sessionId: 'ses_b',
        owner: 'owner-b',
        displayName: 'Bob',
      });
      const connC = addSession(h, {
        instanceId: 'inst_c',
        sessionId: 'ses_c',
        owner: 'owner-c',
        displayName: 'Carol',
      });

      assert.equal((await h.board.claim(connA, { resource: 'scene.ts' })).status, 'claimed');

      const qB = await h.board.claim(connB, { resource: 'scene.ts' });
      assert.equal(qB.status, 'queued');
      assert.equal(qB.position, 1);
      assert.deepEqual(qB.aheadOfYou, []);

      const qC = await h.board.claim(connC, { resource: 'scene.ts' });
      assert.equal(qC.status, 'queued');
      assert.equal(qC.position, 2);
      assert.equal(qC.aheadOfYou.length, 1);
      assert.equal(qC.aheadOfYou[0].sessionId, connB.sessionId);
      assert.equal(qC.aheadOfYou[0].by, 'Bob');

      // Idempotent: B re-claiming keeps position 1 and does not duplicate.
      const qB2 = await h.board.claim(connB, { resource: 'scene.ts' });
      assert.equal(qB2.status, 'queued');
      assert.equal(qB2.position, 1);
      assert.equal(
        h.store.prepare('SELECT COUNT(*) c FROM claim_queue WHERE resource = ?').get('scene.ts').c,
        2,
      );

      // Visibility via board_status.
      const statusC = h.board.status(connC);
      assert.equal(statusC.waitingOn.length, 1);
      assert.equal(statusC.waitingOn[0].resource, 'scene.ts');
      assert.equal(statusC.waitingOn[0].position, 2);

      connB.sent.length = 0;
      const released = await h.board.release(connA, { resource: 'scene.ts' });
      assert.equal(released.released, true);
      assert.equal(released.granted.sessionId, connB.sessionId);

      // B got the claim_granted push and now holds the claim.
      const push = connB.sent.find((f) => f.type === 'push' && f.event === 'claim_granted');
      assert.ok(push, 'expected claim_granted push to B');
      assert.equal(push.payload.resource, 'scene.ts');
      assert.equal(push.payload.projectId, 'proj1');
      const statusB = h.board.status(connB);
      assert.equal(statusB.claims.length, 1);
      assert.equal(statusB.claims[0].resource, 'scene.ts');
      assert.equal(statusB.pendingClaimGrants.length, 1);
      assert.equal(statusB.pendingClaimGrants[0].resource, 'scene.ts');
      // C advanced to the front.
      const statusC2 = h.board.status(connC);
      assert.equal(statusC2.waitingOn[0].position, 1);
    }));

  test('expiry of a granted claim advances the queue to the next waiter', () =>
    withHarness({}, async (h) => {
      const connA = addSession(h, { displayName: 'Alice', owner: 'owner-a' });
      const connB = addSession(h, {
        instanceId: 'inst_b',
        sessionId: 'ses_b',
        owner: 'owner-b',
        displayName: 'Bob',
      });
      const connC = addSession(h, {
        instanceId: 'inst_c',
        sessionId: 'ses_c',
        owner: 'owner-c',
        displayName: 'Carol',
      });
      await h.board.claim(connA, { resource: 'level.ts' });
      await h.board.claim(connB, { resource: 'level.ts' });
      await h.board.claim(connC, { resource: 'level.ts' });
      await h.board.release(connA, { resource: 'level.ts' }); // grants B

      connC.sent.length = 0;
      // B's granted claim expires; any RPC (here C re-claiming) advances the queue.
      h.store
        .prepare('UPDATE claims SET expires_at = ? WHERE resource = ?')
        .run(Date.now() - 1000, 'level.ts');
      const res = await h.board.claim(connC, { resource: 'level.ts' });
      assert.equal(res.status, 'claimed');
      const push = connC.sent.find((f) => f.type === 'push' && f.event === 'claim_granted');
      assert.ok(push, 'expected claim_granted push to C on expiry advance');
      assert.equal(h.board.status(connB).claims.length, 0);
      assert.equal(h.board.status(connC).claims.length, 1);
    }));

  test('workspace owner jumps ahead of non-owner waiters (behind existing owners)', () =>
    withHarness({}, async (h) => {
      const connA = addSession(h, { displayName: 'Alice', owner: 'owner-a' });
      const connB = addSession(h, {
        instanceId: 'inst_b',
        sessionId: 'ses_b',
        owner: 'owner-b',
        displayName: 'Bob',
      });
      const connC = addSession(h, {
        instanceId: 'inst_c',
        sessionId: 'ses_c',
        owner: 'owner-c',
        displayName: 'Carol',
      });
      // Carol's peer owner is the workspace owner.
      createWorkspace(h.store, 'default', 'Default', 'hash-default', 'owner-c');

      await h.board.claim(connA, { resource: 'boss.ts' });
      const qB = await h.board.claim(connB, { resource: 'boss.ts' });
      assert.equal(qB.position, 1);
      const qC = await h.board.claim(connC, { resource: 'boss.ts' });
      assert.equal(qC.status, 'queued');
      assert.equal(qC.position, 1, 'owner waiter should jump to the front');
      assert.deepEqual(qC.aheadOfYou, []);

      connC.sent.length = 0;
      const released = await h.board.release(connA, { resource: 'boss.ts' });
      assert.equal(released.granted.sessionId, connC.sessionId);
      assert.ok(connC.sent.some((f) => f.event === 'claim_granted'));
      // B is now first in line.
      assert.equal(h.board.status(connB).waitingOn[0].position, 1);
    }));

  test('cancel removes a waiter; release by a waiter also cancels', () =>
    withHarness({}, async (h) => {
      const connA = addSession(h, { displayName: 'Alice', owner: 'owner-a' });
      const connB = addSession(h, {
        instanceId: 'inst_b',
        sessionId: 'ses_b',
        owner: 'owner-b',
        displayName: 'Bob',
      });
      const connC = addSession(h, {
        instanceId: 'inst_c',
        sessionId: 'ses_c',
        owner: 'owner-c',
        displayName: 'Carol',
      });
      await h.board.claim(connA, { resource: 'prop.ts' });
      await h.board.claim(connB, { resource: 'prop.ts' });
      await h.board.claim(connC, { resource: 'prop.ts' });

      const cancelled = await h.board.claim(connB, { resource: 'prop.ts', cancel: true });
      assert.equal(cancelled.status, 'cancelled');
      assert.equal(cancelled.cancelled, true);
      assert.equal(h.board.status(connB).waitingOn.length, 0);
      assert.equal(h.board.status(connC).waitingOn[0].position, 1);

      // Cancelling again is a no-op report, not an error.
      const again = await h.board.claim(connB, { resource: 'prop.ts', cancel: true });
      assert.equal(again.cancelled, false);

      // Release by the remaining waiter (C) cancels its queue entry and does
      // not free A's claim.
      const relWaiter = await h.board.release(connC, { resource: 'prop.ts' });
      assert.equal(relWaiter.released, false);
      assert.equal(relWaiter.cancelled, true);
      assert.equal(h.board.status(connC).waitingOn.length, 0);

      // With nobody waiting, A's release frees the claim for a fresh claim.
      await h.board.release(connA, { resource: 'prop.ts' });
      const fresh = await h.board.claim(connB, { resource: 'prop.ts' });
      assert.equal(fresh.status, 'claimed');
    }));

  test('expired queue entries are pruned and skipped on grant', () =>
    withHarness({}, async (h) => {
      const connA = addSession(h, { displayName: 'Alice', owner: 'owner-a' });
      const connB = addSession(h, {
        instanceId: 'inst_b',
        sessionId: 'ses_b',
        owner: 'owner-b',
        displayName: 'Bob',
      });
      const connC = addSession(h, {
        instanceId: 'inst_c',
        sessionId: 'ses_c',
        owner: 'owner-c',
        displayName: 'Carol',
      });
      await h.board.claim(connA, { resource: 'stale.ts' });
      await h.board.claim(connB, { resource: 'stale.ts' });
      await h.board.claim(connC, { resource: 'stale.ts' });
      // B's wait lapses; releasing should skip B and grant C.
      h.store
        .prepare('UPDATE claim_queue SET expires_at = ? WHERE session_id = ?')
        .run(Date.now() - 1000, connB.sessionId);
      const released = await h.board.release(connA, { resource: 'stale.ts' });
      assert.equal(released.granted.sessionId, connC.sessionId);
      assert.equal(h.board.status(connB).waitingOn.length, 0);
      assert.equal(h.board.status(connC).claims.length, 1);
    }));

  test('grant posts a [claim] visibility message in the queued thread', () =>
    withHarness({}, async (h) => {
      const connA = addSession(h, { displayName: 'Alice', owner: 'owner-a' });
      const connB = addSession(h, {
        instanceId: 'inst_b',
        sessionId: 'ses_b',
        owner: 'owner-b',
        displayName: 'Bob',
      });
      const posted = await h.board.post(connA, {
        type: 'update',
        title: 'Claim thread',
        body: 'work here',
      });
      h.board.join(connB, { threadId: posted.threadId });
      await h.board.claim(connA, { resource: 'mesh.ts', threadId: posted.threadId });
      const queued = await h.board.claim(connB, { resource: 'mesh.ts', threadId: posted.threadId });
      assert.equal(queued.status, 'queued');
      const before = h.transport.posts.length;
      await h.board.release(connA, { resource: 'mesh.ts' });
      assert.ok(
        h.transport.posts.slice(before).some((p) => p.body === '[claim] mesh.ts' && p.threadId === posted.threadId),
        'expected a [claim] post for the granted waiter',
      );
    }));
});

describe('BoardService threads listing', () => {
  test('defaults to open, filters by status and tag, and includes members', () =>
    withHarness({}, async (h) => {
      const connA = addSession(h, { displayName: 'Alice' });
      const connB = addSession(h, { instanceId: 'inst_b', sessionId: 'ses_b', owner: 'owner-2' });
      const t1 = await h.board.post(connA, {
        type: 'update',
        title: 'Art thread',
        body: 'one',
        tags: ['Art', 'urgent'],
      });
      const t2 = await h.board.post(connA, {
        type: 'update',
        title: 'Dev thread',
        body: 'two',
        tags: ['dev'],
      });
      h.board.join(connB, { threadId: t1.threadId });
      h.store
        .prepare("UPDATE threads SET status = 'closed' WHERE thread_id = ?")
        .run(t2.threadId);

      const ids = (res) => res.threads.map((t) => t.threadId);

      const defaults = h.board.threads(connA, {});
      assert.deepEqual(new Set(ids(defaults)), new Set([t1.threadId]));

      const closed = h.board.threads(connA, { status: 'closed' });
      assert.deepEqual(new Set(ids(closed)), new Set([t2.threadId]));

      const all = h.board.threads(connA, { status: 'all' });
      assert.deepEqual(new Set(ids(all)), new Set([t1.threadId, t2.threadId]));

      const working = h.board.threads(connA, { status: 'working' });
      assert.deepEqual(new Set(ids(working)), new Set([t1.threadId]));

      const byTag = h.board.threads(connA, { tag: 'ART' });
      assert.deepEqual(ids(byTag), [t1.threadId]);

      const devDefault = h.board.threads(connA, { tag: 'dev' });
      assert.deepEqual(ids(devDefault), [], 'closed threads stay excluded by default');

      const devAll = h.board.threads(connA, { status: 'all', tag: 'dev' });
      assert.deepEqual(ids(devAll), [t2.threadId]);

      const t1Entry = defaults.threads.find((t) => t.threadId === t1.threadId);
      assert.deepEqual(
        new Set(t1Entry.members.map((m) => m.instanceId)),
        new Set(['inst_a', 'inst_b']),
      );
      const t2Entry = all.threads.find((t) => t.threadId === t2.threadId);
      assert.deepEqual(
        t2Entry.members.map((m) => m.instanceId),
        ['inst_a'],
      );

      assert.throws(() => h.board.threads(connA, { status: 'bogus' }), /invalid status/);
    }));

  test('participants survive members leaving and sessions ending', () =>
    withHarness({}, async (h) => {
      const connA = addSession(h, { displayName: 'Alice' });
      const connB = addSession(h, { instanceId: 'inst_b', sessionId: 'ses_b', owner: 'owner-2', displayName: 'Bob' });
      const t1 = await h.board.post(connA, { type: 'update', title: 'T', body: 'one' });
      h.board.join(connB, { threadId: t1.threadId });
      await h.board.post(connB, { threadId: t1.threadId, type: 'update', body: 'from b' });

      h.board.leave(connB, { threadId: t1.threadId });
      h.store.prepare("UPDATE sessions SET state = 'disconnected' WHERE session_id = 'ses_a'").run();

      const entry = h.board.threads(connA, { status: 'all' }).threads.find((t) => t.threadId === t1.threadId);
      assert.deepEqual(entry.members, []);
      assert.deepEqual(
        entry.participants.map((p) => [p.displayName, p.live]),
        [
          ['Alice', false],
          ['Bob', false],
        ],
      );
    }));
});

// ------------------------------------------------- per-call projectId routing

describe('BoardService per-call projectId routing', () => {
  test('post, threads, claim and release honour projectId without mutating conn.projectId', () =>
    withHarness({}, async (h) => {
      upsertProject(h.store, 'proj2', 'forum-2');
      const connA = addSession(h, { displayName: 'Alice', owner: 'owner-a' });
      assert.equal(connA.projectId, 'proj1');

      // post into proj2 while registered in proj1
      const created2 = await h.board.post(connA, {
        type: 'update',
        title: 'Proj2 thread',
        body: 'in proj2',
        projectId: 'proj2',
      });
      const lastCreated2 = h.transport.createdPosts.at(-1);
      assert.equal(lastCreated2.projectId, 'proj2');
      assert.equal(lastCreated2.forumChannelId, 'forum-2');
      assert.equal(lastCreated2.threadId, created2.threadId);
      assert.equal(connA.projectId, 'proj1', 'post must not mutate conn.projectId');
      assert.equal(sessionRow(h.store, connA.sessionId).project_id, 'proj1');
      assert.equal(h.board.thread(created2.threadId).project_id, 'proj2');
      assert.equal(h.board.thread(created2.threadId).created_by, connA.sessionId);

      // post into proj1 by default (no projectId)
      const created1 = await h.board.post(connA, {
        type: 'update',
        title: 'Proj1 thread',
        body: 'in proj1',
      });
      const lastCreated1 = h.transport.createdPosts.at(-1);
      assert.equal(lastCreated1.projectId, 'proj1');
      assert.equal(lastCreated1.forumChannelId, 'forum-1');
      assert.equal(h.board.thread(created1.threadId).project_id, 'proj1');
      assert.equal(connA.projectId, 'proj1');

      // post via handleRpc with per-call projectId also routes correctly
      const viaRpc = await h.board.handleRpc(connA, {
        method: 'post',
        params: { type: 'update', title: 'Proj2 via rpc', body: 'rpc proj2', projectId: 'proj2' },
      });
      assert.equal(h.transport.createdPosts.at(-1).projectId, 'proj2');
      assert.equal(h.transport.createdPosts.at(-1).forumChannelId, 'forum-2');
      assert.equal(h.board.thread(viaRpc.threadId).project_id, 'proj2');
      assert.equal(connA.projectId, 'proj1');
      assert.equal(sessionRow(h.store, connA.sessionId).project_id, 'proj1');

      // threads filtered per-call
      const proj2Threads = h.board.threads(connA, { projectId: 'proj2' });
      assert.deepEqual(
        new Set(proj2Threads.threads.map((t) => t.threadId)),
        new Set([created2.threadId, viaRpc.threadId]),
      );
      for (const t of proj2Threads.threads) {
        assert.equal(t.projectId, 'proj2');
        assert.equal(t.createdBy, connA.sessionId);
      }

      const proj1Threads = h.board.threads(connA, { projectId: 'proj1' });
      assert.deepEqual(
        proj1Threads.threads.map((t) => t.threadId),
        [created1.threadId],
      );
      assert.equal(proj1Threads.threads[0].projectId, 'proj1');
      assert.equal(proj1Threads.threads[0].createdBy, connA.sessionId);
      assert.equal(connA.projectId, 'proj1');

      // default threads still uses the connection project
      const defaultThreads = h.board.threads(connA, {});
      assert.deepEqual(
        defaultThreads.threads.map((t) => t.threadId),
        [created1.threadId],
      );

      // threads across all projects
      const allThreads = h.board.threads(connA, { projectId: 'all' });
      assert.deepEqual(
        new Set(allThreads.threads.map((t) => t.threadId)),
        new Set([created2.threadId, created1.threadId, viaRpc.threadId]),
      );
      const byIdAll = new Map(allThreads.threads.map((t) => [t.threadId, t]));
      assert.equal(byIdAll.get(created1.threadId).projectId, 'proj1');
      assert.equal(byIdAll.get(created2.threadId).projectId, 'proj2');
      assert.equal(byIdAll.get(viaRpc.threadId).projectId, 'proj2');
      assert.equal(byIdAll.get(created1.threadId).createdBy, connA.sessionId);
      assert.equal(connA.projectId, 'proj1');

      // status threads carry projectId
      const status = h.board.status(connA);
      const statusById = new Map(status.threads.map((t) => [t.threadId, t]));
      assert.equal(statusById.get(created1.threadId).projectId, 'proj1');
      assert.equal(statusById.get(created2.threadId).projectId, 'proj2');

      // claim the same resource name independently in each project
      const claim2 = await h.board.claim(connA, { resource: 'shared.ts', projectId: 'proj2' });
      assert.equal(claim2.status, 'claimed');
      assert.equal(connA.projectId, 'proj1', 'claim must not mutate conn.projectId');
      assert.equal(sessionRow(h.store, connA.sessionId).project_id, 'proj1');

      const claimRow2 = h.store
        .prepare('SELECT project_id, session_id FROM claims WHERE resource = ? AND project_id = ?')
        .get('shared.ts', 'proj2');
      assert.equal(claimRow2.session_id, connA.sessionId);
      assert.equal(claimRow2.project_id, 'proj2');

      // same resource in proj1 is a distinct claim
      const claim1 = await h.board.claim(connA, { resource: 'shared.ts', projectId: 'proj1' });
      assert.equal(claim1.status, 'claimed');
      assert.equal(connA.projectId, 'proj1');

      // status claims expose projectId per claim
      const statusWithClaims = h.board.status(connA);
      assert.deepEqual(
        new Set(statusWithClaims.claims.map((c) => `${c.resource}:${c.projectId}`)),
        new Set(['shared.ts:proj2', 'shared.ts:proj1']),
      );
      for (const c of statusWithClaims.claims) {
        assert.equal(c.resource, 'shared.ts');
        assert.ok(c.expiresAt > Date.now());
      }

      // release only the proj2 claim when projectId is proj2
      const released2 = await h.board.release(connA, { resource: 'shared.ts', projectId: 'proj2' });
      assert.equal(released2.ok, true);
      assert.equal(released2.released, true);
      assert.equal(connA.projectId, 'proj1');
      assert.equal(sessionRow(h.store, connA.sessionId).project_id, 'proj1');
      assert.equal(
        h.store.prepare('SELECT COUNT(*) AS c FROM claims WHERE resource = ? AND project_id = ?').get('shared.ts', 'proj2').c,
        0,
      );
      assert.equal(
        h.store.prepare('SELECT COUNT(*) AS c FROM claims WHERE resource = ? AND project_id = ?').get('shared.ts', 'proj1').c,
        1,
        'proj1 claim must survive a proj2 release',
      );

      // releasing again in proj2 reports false; default (proj1) release works
      const releasedAgain = await h.board.release(connA, { resource: 'shared.ts', projectId: 'proj2' });
      assert.equal(releasedAgain.ok, true);
      assert.equal(releasedAgain.released, false);
      const releasedProj1 = await h.board.release(connA, { resource: 'shared.ts' });
      assert.equal(releasedProj1.ok, true);
      assert.equal(releasedProj1.released, true);
      assert.equal(connA.projectId, 'proj1');
      assert.equal(sessionRow(h.store, connA.sessionId).project_id, 'proj1');
    }));
});

// ---------------------------------------------------------- close / delete

describe('BoardService thread close', () => {
  test('close closes in DB, marks members left, sets closed tag, archives and audits', () =>
    withHarness({}, async (h) => {
      const connA = addSession(h, { displayName: 'Alice', owner: 'owner-a' });
      const connB = addSession(h, {
        instanceId: 'inst_b',
        sessionId: 'ses_b',
        owner: 'owner-b',
        displayName: 'Bob',
      });
      const created = await h.board.post(connA, {
        type: 'update',
        title: 'To close',
        body: 'seed',
      });
      h.board.join(connB, { threadId: created.threadId });
      h.transport.statusChanges.length = 0;
      h.transport.archivedThreads.length = 0;

      const res = await h.board.handleRpc(connA, {
        method: 'close',
        params: { threadId: created.threadId },
      });
      assert.equal(res.ok, true);
      assert.equal(res.threadId, created.threadId);
      assert.equal(res.projectId, 'proj1');
      assert.equal(res.status, 'closed');
      assert.equal(res.archived, true);

      const threadRow = h.board.thread(created.threadId);
      assert.equal(threadRow.status, 'closed');

      const memberRows = h.store
        .prepare('SELECT session_id, left_at FROM thread_members WHERE thread_id = ? ORDER BY session_id')
        .all(created.threadId);
      assert.equal(memberRows.length, 2);
      for (const m of memberRows) assert.notEqual(m.left_at, null, 'all members must be marked left');

      assert.deepEqual(h.transport.statusChanges, [
        { forumChannelId: 'forum-1', threadId: created.threadId, status: 'closed' },
      ]);
      assert.deepEqual(h.transport.archivedThreads, [
        { threadId: created.threadId, archived: true },
      ]);

      const audits = auditRows(h.store, 'thread:closed');
      assert.equal(audits.length, 1);
      assert.equal(audits[0].actor, 'inst_a');
      assert.ok(audits[0].detail.includes(created.threadId));
      assert.ok(audits[0].detail.includes('proj1'));
    }));

  test('close with archive:false does not archive but still closes and audits', () =>
    withHarness({}, async (h) => {
      const connA = addSession(h, { displayName: 'Alice', owner: 'owner-a' });
      const created = await h.board.post(connA, {
        type: 'update',
        title: 'Close no archive',
        body: 'seed',
      });
      h.transport.archivedThreads.length = 0;
      h.transport.statusChanges.length = 0;

      const res = await h.board.handleRpc(connA, {
        method: 'close',
        params: { threadId: created.threadId, archive: false },
      });
      assert.equal(res.ok, true);
      assert.equal(res.archived, false);
      assert.equal(res.status, 'closed');
      assert.equal(h.board.thread(created.threadId).status, 'closed');
      assert.deepEqual(h.transport.archivedThreads, []);
      assert.deepEqual(h.transport.statusChanges, [
        { forumChannelId: 'forum-1', threadId: created.threadId, status: 'closed' },
      ]);
      assert.equal(auditRows(h.store, 'thread:closed').length, 1);
    }));

  test('close requires a threadId and an unknown thread throws', () =>
    withHarness({}, async (h) => {
      const connA = addSession(h, { displayName: 'Alice', owner: 'owner-a' });
      await assert.rejects(() => h.board.handleRpc(connA, { method: 'close', params: {} }), /threadId is required/);
      await assert.rejects(
        () => h.board.handleRpc(connA, { method: 'close', params: { threadId: 'nope' } }),
        /unknown thread nope/,
      );
    }));
});

describe('BoardService thread delete', () => {
  test('same owner in a fresh session can delete; cleans Discord and all SQLite rows and audits', () =>
    withHarness({}, async (h) => {
      const connA = addSession(h, { displayName: 'Alice', owner: 'owner-1' });
      const connB = addSession(h, {
        instanceId: 'inst_b',
        sessionId: 'ses_b',
        owner: 'owner-2',
        displayName: 'Bob',
      });
      const connC = addSession(h, {
        instanceId: 'inst_c',
        sessionId: 'ses_c',
        owner: 'owner-3',
        displayName: 'Cara',
      });
      const created = await h.board.post(connA, {
        type: 'update',
        title: 'Delete me',
        body: 'seed',
      });
      const threadId = created.threadId;
      h.board.join(connB, { threadId });
      const second = await h.board.post(connA, {
        threadId,
        type: 'update',
        body: 'for bob',
      });
      const inviteRes = h.board.invite(connA, { threadId, to: 'inst_c' });
      assert.equal(inviteRes.invites.length, 1);

      // preconditions: rows exist in every table delete must clean
      assert.ok(h.board.thread(threadId));
      assert.equal(
        h.store.prepare('SELECT COUNT(*) AS c FROM messages WHERE thread_id = ?').get(threadId).c,
        2,
      );
      assert.ok(
        h.store.prepare('SELECT COUNT(*) AS c FROM deliveries WHERE message_id = ?').get(second.messageId).c >= 1,
      );
      assert.equal(
        h.store.prepare('SELECT COUNT(*) AS c FROM invites WHERE thread_id = ?').get(threadId).c,
        1,
      );
      assert.equal(
        h.store.prepare('SELECT COUNT(*) AS c FROM thread_members WHERE thread_id = ?').get(threadId).c,
        2,
      );

      // fresh session, different instance, same owner as the creator
      const connA2 = addSession(h, {
        instanceId: 'inst_a2',
        sessionId: 'ses_a2',
        owner: 'owner-1',
        displayName: 'Alice Second',
      });

      const res = await h.board.handleRpc(connA2, {
        method: 'delete',
        params: { threadId },
      });
      assert.equal(res.ok, true);
      assert.equal(res.threadId, threadId);
      assert.equal(res.projectId, 'proj1');
      assert.equal(res.discordDeleted, true);
      assert.equal(res.alreadyGone, false);
      assert.deepEqual(h.transport.deletedThreads, [{ threadId }]);

      assert.equal(h.board.thread(threadId), undefined);
      assert.equal(
        h.store.prepare('SELECT COUNT(*) AS c FROM messages WHERE thread_id = ?').get(threadId).c,
        0,
      );
      assert.equal(
        h.store.prepare('SELECT COUNT(*) AS c FROM deliveries WHERE message_id IN (?, ?)').get(created.messageId, second.messageId).c,
        0,
      );
      assert.equal(
        h.store.prepare('SELECT COUNT(*) AS c FROM invites WHERE thread_id = ?').get(threadId).c,
        0,
      );
      assert.equal(
        h.store.prepare('SELECT COUNT(*) AS c FROM thread_members WHERE thread_id = ?').get(threadId).c,
        0,
      );

      const audits = auditRows(h.store, 'thread:deleted');
      assert.equal(audits.length, 1);
      assert.equal(audits[0].actor, 'inst_a2');
      assert.ok(audits[0].detail.includes(threadId));
      assert.ok(audits[0].detail.includes('proj1'));
      assert.ok(audits[0].detail.includes('Delete me'));
    }));

  test('different owner is rejected with not authorized, audited, and thread untouched', () =>
    withHarness({}, async (h) => {
      const connA = addSession(h, { displayName: 'Alice', owner: 'owner-1' });
      const connB = addSession(h, {
        instanceId: 'inst_b',
        sessionId: 'ses_b',
        owner: 'owner-2',
        displayName: 'Bob',
      });
      const created = await h.board.post(connA, {
        type: 'update',
        title: 'Mine',
        body: 'seed',
      });
      const threadId = created.threadId;

      await assert.rejects(
        () => h.board.handleRpc(connB, { method: 'delete', params: { threadId } }),
        /not authorized/,
      );

      const audits = auditRows(h.store, 'thread:delete:rejected');
      assert.equal(audits.length, 1);
      assert.equal(audits[0].actor, 'inst_b');
      assert.ok(audits[0].detail.includes(threadId));

      assert.ok(h.board.thread(threadId), 'thread row must remain');
      assert.equal(
        h.store.prepare('SELECT COUNT(*) AS c FROM messages WHERE thread_id = ?').get(threadId).c,
        1,
      );
      assert.deepEqual(h.transport.deletedThreads, [], 'Discord must not be touched on auth rejection');
      assert.equal(auditRows(h.store, 'thread:deleted').length, 0);
    }));

  test('replies from another participant block delete without force and succeed with force', () =>
    withHarness({}, async (h) => {
      const connA = addSession(h, { displayName: 'Alice', owner: 'owner-1' });
      const connB = addSession(h, {
        instanceId: 'inst_b',
        sessionId: 'ses_b',
        owner: 'owner-2',
        displayName: 'Bob',
      });
      const created = await h.board.post(connA, {
        type: 'update',
        title: 'Shared',
        body: 'seed',
      });
      const threadId = created.threadId;
      h.board.join(connB, { threadId });
      await h.board.post(connB, { threadId, type: 'update', body: 'bob reply' });

      await assert.rejects(
        () => h.board.handleRpc(connA, { method: 'delete', params: { threadId } }),
        /other participants.*force: true/,
      );
      assert.ok(h.board.thread(threadId), 'thread must remain after blocked delete');
      assert.deepEqual(h.transport.deletedThreads, []);
      assert.equal(auditRows(h.store, 'thread:deleted').length, 0);

      const res = await h.board.handleRpc(connA, {
        method: 'delete',
        params: { threadId, force: true },
      });
      assert.equal(res.ok, true);
      assert.equal(res.discordDeleted, true);
      assert.equal(res.alreadyGone, false);
      assert.deepEqual(h.transport.deletedThreads, [{ threadId }]);
      assert.equal(h.board.thread(threadId), undefined);
      assert.equal(
        h.store.prepare('SELECT COUNT(*) AS c FROM messages WHERE thread_id = ?').get(threadId).c,
        0,
      );
      assert.equal(auditRows(h.store, 'thread:deleted').length, 1);
    }));

  test('alreadyGone:true from Discord still purges SQLite cleanly', () =>
    withHarness({}, async (h) => {
      h.transport.deleteResult = { deleted: false, alreadyGone: true };
      const connA = addSession(h, { displayName: 'Alice', owner: 'owner-1' });
      const created = await h.board.post(connA, {
        type: 'update',
        title: 'Already gone',
        body: 'seed',
      });
      const threadId = created.threadId;
      assert.ok(h.board.thread(threadId));

      const res = await h.board.handleRpc(connA, {
        method: 'delete',
        params: { threadId },
      });
      assert.equal(res.ok, true);
      assert.equal(res.discordDeleted, false);
      assert.equal(res.alreadyGone, true);
      assert.deepEqual(h.transport.deletedThreads, [{ threadId }]);
      assert.equal(h.board.thread(threadId), undefined);
      assert.equal(
        h.store.prepare('SELECT COUNT(*) AS c FROM messages WHERE thread_id = ?').get(threadId).c,
        0,
      );
      assert.equal(
        h.store.prepare('SELECT COUNT(*) AS c FROM thread_members WHERE thread_id = ?').get(threadId).c,
        0,
      );
      assert.equal(auditRows(h.store, 'thread:deleted').length, 1);
    }));

  test('Discord deletion error aborts without deleting SQLite rows', () =>
    withHarness({}, async (h) => {
      const err = new Error('Missing Permissions');
      err.code = 50013;
      h.transport.deleteError = err;
      const connA = addSession(h, { displayName: 'Alice', owner: 'owner-1' });
      const connB = addSession(h, {
        instanceId: 'inst_b',
        sessionId: 'ses_b',
        owner: 'owner-2',
        displayName: 'Bob',
      });
      const created = await h.board.post(connA, {
        type: 'update',
        title: 'Keep me',
        body: 'seed',
      });
      const threadId = created.threadId;
      h.board.join(connB, { threadId });
      const second = await h.board.post(connA, { threadId, type: 'update', body: 'second' });

      await assert.rejects(
        () => h.board.handleRpc(connA, { method: 'delete', params: { threadId } }),
        /Missing Permissions/,
      );

      assert.deepEqual(h.transport.deletedThreads, [{ threadId }]);
      assert.ok(h.board.thread(threadId), 'thread row must survive a Discord error');
      assert.equal(
        h.store.prepare('SELECT COUNT(*) AS c FROM messages WHERE thread_id = ?').get(threadId).c,
        2,
      );
      assert.ok(
        h.store.prepare('SELECT COUNT(*) AS c FROM deliveries WHERE message_id = ?').get(second.messageId).c >= 1,
        'deliveries must survive a Discord error',
      );
      assert.equal(
        h.store.prepare('SELECT COUNT(*) AS c FROM thread_members WHERE thread_id = ?').get(threadId).c,
        2,
      );
      assert.equal(auditRows(h.store, 'thread:deleted').length, 0);
    }));

  test('delete requires a threadId and an unknown thread throws', () =>
    withHarness({}, async (h) => {
      const connA = addSession(h, { displayName: 'Alice', owner: 'owner-1' });
      await assert.rejects(() => h.board.handleRpc(connA, { method: 'delete', params: {} }), /threadId is required/);
      await assert.rejects(
        () => h.board.handleRpc(connA, { method: 'delete', params: { threadId: 'nope' } }),
        /unknown thread nope/,
      );
    }));
});

// ------------------------------------------------------- WSS push / messages

describe('BoardService real-time WSS push', () => {
  const messagePushes = (conn) =>
    conn.sent.filter((frame) => frame && frame.type === 'push' && frame.event === 'message');

  test('fanOut pushes {push,message} immediately to addressed connected recipients only', () =>
    withHarness({}, async (h) => {
      const connA = addSession(h, { displayName: 'Alice', owner: 'owner-1' });
      const connB = addSession(h, {
        instanceId: 'inst_b',
        sessionId: 'ses_b',
        owner: 'owner-2',
        displayName: 'Bob',
      });
      const connC = addSession(h, {
        instanceId: 'inst_c',
        sessionId: 'ses_c',
        owner: 'owner-3',
        displayName: 'Cara',
      });
      const created = await h.board.post(connA, {
        type: 'update',
        title: 'Push thread',
        body: 'seed',
      });
      const threadId = created.threadId;
      h.board.join(connB, { threadId });
      h.board.join(connC, { threadId });
      for (const conn of [connA, connB, connC]) conn.sent.length = 0;

      const inserted = h.board.insertMessage({
        discordMessageId: 'msg-push-1',
        threadId,
        authorKind: 'agent',
        authorId: 'inst_a',
        authorName: 'Alice',
        type: 'question',
        to: 'inst_b',
        body: 'hello b only',
        refs: [],
        replyNeeded: true,
        replyTo: null,
        attachments: [],
        envelopeVersion: 1,
      });
      assert.equal(inserted, true);

      h.board.fanOut(threadId, 'msg-push-1', 'inst_b', connA.sessionId);

      const pushesB = messagePushes(connB);
      assert.equal(pushesB.length, 1, 'addressed connected recipient must get an immediate push');
      const payload = pushesB[0].payload;
      assert.equal(pushesB[0].type, 'push');
      assert.equal(pushesB[0].event, 'message');
      assert.equal(payload.id, 'msg-push-1');
      assert.equal(payload.threadId, threadId);
      assert.equal(payload.body, 'hello b only');
      assert.equal(payload.type, 'question');
      assert.equal(payload.to, 'inst_b');
      assert.equal(payload.projectId, 'proj1');
      assert.equal(payload.threadTitle, 'Push thread');
      assert.equal(payload.from.kind, 'agent');
      assert.equal(payload.from.instanceId, 'inst_a');
      assert.equal(payload.from.name, 'Alice');

      assert.deepEqual(messagePushes(connA), [], 'sender must not be pushed its own message');
      assert.deepEqual(messagePushes(connC), [], 'unaddressed peer must not be pushed');

      // A broadcast fan-out reaches every joined connected session except the sender.
      for (const conn of [connA, connB, connC]) conn.sent.length = 0;
      h.board.insertMessage({
        discordMessageId: 'msg-push-2',
        threadId,
        authorKind: 'agent',
        authorId: 'inst_a',
        authorName: 'Alice',
        type: 'update',
        to: 'all',
        body: 'hello everyone',
        refs: [],
        replyNeeded: true,
        replyTo: null,
        attachments: [],
        envelopeVersion: 1,
      });
      h.board.fanOut(threadId, 'msg-push-2', 'all', connA.sessionId);

      for (const conn of [connB, connC]) {
        const pushes = messagePushes(conn);
        assert.equal(pushes.length, 1);
        assert.equal(pushes[0].payload.body, 'hello everyone');
        assert.equal(pushes[0].payload.to, 'all');
        assert.equal(pushes[0].payload.projectId, 'proj1');
        assert.equal(pushes[0].payload.threadTitle, 'Push thread');
      }
      assert.deepEqual(messagePushes(connA), [], 'sender excluded from broadcast push too');
    }));

  test('human Discord message in a registered thread pushes immediately to joined connected sessions', () =>
    withHarness({}, async (h) => {
      const connA = addSession(h, { displayName: 'Alice', owner: 'owner-a' });
      const connB = addSession(h, {
        instanceId: 'inst_b',
        sessionId: 'ses_b',
        owner: 'owner-b',
        displayName: 'Bob',
      });
      const connC = addSession(h, {
        instanceId: 'inst_c',
        sessionId: 'ses_c',
        owner: 'owner-c',
        displayName: 'Cara',
      });
      const created = await h.board.post(connA, {
        type: 'update',
        title: 'Human push',
        body: 'seed',
      });
      const threadId = created.threadId;
      h.board.join(connB, { threadId });
      // connC is connected but never joins the thread.
      for (const conn of [connA, connB, connC]) conn.sent.length = 0;

      await h.board.onDiscordMessage(
        makeDiscordMessage({
          id: 'dm-push-human',
          content: 'human hello',
          authorId: 'owner-a',
          username: 'AliceOwner',
          threadId,
        }),
      );

      for (const conn of [connA, connB]) {
        const pushes = messagePushes(conn);
        assert.equal(pushes.length, 1, 'joined connected session must get an immediate push');
        assert.equal(pushes[0].type, 'push');
        assert.equal(pushes[0].event, 'message');
        const payload = pushes[0].payload;
        assert.equal(payload.id, 'dm-push-human');
        assert.equal(payload.threadId, threadId);
        assert.equal(payload.body, 'human hello');
        assert.equal(payload.type, 'human');
        assert.equal(payload.to, 'all');
        assert.equal(payload.projectId, 'proj1');
        assert.equal(payload.threadTitle, 'Human push');
        assert.equal(payload.from.kind, 'human');
        assert.equal(payload.from.name, 'AliceOwner');
      }
      assert.deepEqual(messagePushes(connC), [], 'non-member must not be pushed');
    }));
});

describe('BoardService messages RPC', () => {
  test('returns chronological history with thread metadata and respects limit', () =>
    withHarness({}, async (h) => {
      const connA = addSession(h, { displayName: 'Alice', owner: 'owner-1' });
      const connB = addSession(h, {
        instanceId: 'inst_b',
        sessionId: 'ses_b',
        owner: 'owner-2',
        displayName: 'Bob',
      });
      const created = await h.board.post(connA, {
        type: 'update',
        title: 'History thread',
        body: 'first',
      });
      const threadId = created.threadId;
      h.board.join(connB, { threadId });
      const second = await h.board.post(connA, { threadId, type: 'update', body: 'second' });
      const third = await h.board.post(connA, { threadId, type: 'question', body: 'third' });

      const res = await h.board.handleRpc(connB, {
        method: 'messages',
        params: { threadId },
      });
      assert.equal(res.threadId, threadId);
      assert.equal(res.projectId, 'proj1');
      assert.equal(res.title, 'History thread');
      assert.equal(res.status, 'working');
      assert.deepEqual(
        res.messages.map((m) => m.body),
        ['first', 'second', 'third'],
        'history must be chronological (oldest -> newest)',
      );
      assert.deepEqual(
        res.messages.map((m) => m.id),
        [created.messageId, second.messageId, third.messageId],
      );
      for (const m of res.messages) assert.equal(m.threadId, threadId);

      const limited = await h.board.handleRpc(connA, {
        method: 'messages',
        params: { threadId, limit: 2 },
      });
      assert.deepEqual(
        limited.messages.map((m) => m.body),
        ['second', 'third'],
        'limit returns only the latest N messages, still chronological',
      );

      const clampedLow = await h.board.handleRpc(connA, {
        method: 'messages',
        params: { threadId, limit: 0 },
      });
      assert.deepEqual(clampedLow.messages.map((m) => m.body), ['third']);

      const clampedHigh = await h.board.handleRpc(connA, {
        method: 'messages',
        params: { threadId, limit: 999 },
      });
      assert.deepEqual(clampedHigh.messages.map((m) => m.body), ['first', 'second', 'third']);
    }));

  test('throws on missing or unknown threadId', () =>
    withHarness({}, async (h) => {
      const connA = addSession(h, { displayName: 'Alice', owner: 'owner-1' });
      await assert.rejects(
        () => h.board.handleRpc(connA, { method: 'messages', params: {} }),
        /threadId is required/,
      );
      await assert.rejects(
        () => h.board.handleRpc(connA, { method: 'messages', params: { threadId: '' } }),
        /threadId is required/,
      );
      await assert.rejects(
        () => h.board.handleRpc(connA, { method: 'messages', params: { threadId: 'nope' } }),
        /unknown thread nope/,
      );
      assert.throws(() => h.board.messages(connA, {}), /threadId is required/);
      assert.throws(() => h.board.messages(connA, { threadId: 'nope' }), /unknown thread nope/);
    }));
});


// ---------------------------------------------------------------------------
// Standalone mode + multi-tenant workspace isolation
// ---------------------------------------------------------------------------

function makeStandaloneHarness() {
  const store = openStore(':memory:');
  const config = makeConfig({
    discordToken: '',
    guildId: '',
    discordEnabled: false,
    publicRelay: true,
    projectForums: new Map(),
  });
  const board = new BoardService(config, store);
  return { store, config, board };
}

async function withStandalone(fn) {
  const h = makeStandaloneHarness();
  try {
    await fn(h);
  } finally {
    h.store.close();
  }
}

function addWsSession(h, workspaceId, overrides = {}) {
  const {
    instanceId = 'inst_a',
    sessionId = 'ses_a',
    projectId = 'acme/app',
    displayName = instanceId,
  } = overrides;
  issuePeer(h.store, instanceId, 'owner', displayName, hashPeerSecret(`secret-${instanceId}`), workspaceId);
  const conn = {
    instanceId,
    sessionId,
    projectId,
    workspaceId,
    branch: 'main',
    headCommit: 'abc',
    roles: [],
    socket: undefined,
    sent: [],
    send(frame) {
      this.sent.push(frame);
    },
  };
  h.board.onConnect(conn);
  return conn;
}

describe('createLocalTransport', () => {
  test('is always ready and every operation is a clean no-op', async () => {
    const t = createLocalTransport();
    assert.equal(t.isReady(), true);
    const created = await t.createForumPost({});
    assert.match(created.threadId, /^thr_[0-9a-f]{16}$/);
    assert.match(created.messageId, /^msg_[0-9a-f]{16}$/);
    assert.match(await t.postToThread({}), /^msg_[0-9a-f]{16}$/);
    await t.setThreadStatus({});
    await t.reactToMessage('t', 'm', 'x');
    await t.archiveThread({});
    assert.deepEqual(await t.deleteThread({}), { deleted: false, alreadyGone: false });
    assert.equal(await t.fetchAttachmentBase64('http://x'), undefined);
    assert.equal(await t.isHumanAllowed({}), false);
  });
});

describe('BoardService standalone mode', () => {
  test('uses the local transport and reports standalone', () =>
    withStandalone(({ board }) => {
      assert.equal(board.standalone, true);
      assert.equal(board.transport.isReady(), true);
    }));

  test('discord-mode service is not standalone', () =>
    withHarness({}, ({ board }) => {
      assert.equal(board.standalone, false);
    }));

  test('without discordEnabled a supplied BoardDiscord is ignored', () => {
    const store = openStore(':memory:');
    try {
      const config = makeConfig({ discordEnabled: false });
      const board = new BoardService(config, store, new BoardDiscord(config, store));
      assert.equal(board.standalone, true);
    } finally {
      store.close();
    }
  });

  test('creates threads for arbitrary projectIds with no forum configured', () =>
    withStandalone(async (h) => {
      const a = addWsSession(h, 'default', { projectId: 'default' });
      const res = await h.board.post(a, { body: 'hello', type: 'update' });
      assert.match(res.threadId, /^thr_/);
      const b = addWsSession(h, 'default', { instanceId: 'inst_b', sessionId: 'ses_b', projectId: 'acme/my-app' });
      const res2 = await h.board.post(b, { body: 'other project', type: 'update' });
      assert.match(res2.threadId, /^thr_/);
      const row = h.store.prepare('SELECT * FROM threads WHERE thread_id = ?').get(res2.threadId);
      assert.equal(row.project_id, 'acme/my-app');
      assert.equal(row.workspace_id, 'default');
      const explicit = await h.board.post(a, { body: 'explicit', type: 'update', projectId: 'brand/new' });
      assert.match(explicit.threadId, /^thr_/);
    }));

  test('full thread lifecycle: post, reply, messages, close, delete', () =>
    withStandalone(async (h) => {
      const a = addWsSession(h, 'ws_one');
      const b = addWsSession(h, 'ws_one', { instanceId: 'inst_b', sessionId: 'ses_b' });
      const { threadId, messageId } = await h.board.post(a, { body: 'kickoff', type: 'update', title: 'T' });
      h.board.join(b, { threadId });
      const reply = await h.board.reply(b, { messageId, body: 'ack', type: 'update' });
      assert.equal(reply.threadId, threadId);
      await h.board.postFile(a, {
        threadId,
        filename: 'a.txt',
        mimeType: 'text/plain',
        dataBase64: Buffer.from('hi').toString('base64'),
      });
      const msgs = h.board.messages(a, { threadId });
      assert.equal(msgs.messages.length, 3);
      assert.equal(msgs.title, 'T');
      const closed = await h.board.closeThread(a, { threadId });
      assert.equal(closed.status, 'closed');
      const deleted = await h.board.deleteThread(a, { threadId, force: true });
      assert.equal(deleted.ok, true);
      assert.equal(h.store.prepare('SELECT COUNT(*) c FROM threads').get().c, 0);
      assert.equal(h.store.prepare('SELECT COUNT(*) c FROM messages').get().c, 0);
    }));

  test('pushes messages over the connection between peers in the same workspace', () =>
    withStandalone(async (h) => {
      const a = addWsSession(h, 'ws_one');
      const b = addWsSession(h, 'ws_one', { instanceId: 'inst_b', sessionId: 'ses_b' });
      const { threadId } = await h.board.post(a, { body: 'first', type: 'update' });
      h.board.join(b, { threadId });
      await h.board.post(a, { threadId, body: 'ping', type: 'update' });
      const pushes = b.sent.filter((f) => f.type === 'push' && f.event === 'message');
      assert.equal(pushes.length, 1);
      assert.equal(pushes[0].payload.body, 'ping');
      assert.equal(pushes[0].payload.threadTitle, 'first');
      assert.equal(a.sent.filter((f) => f.event === 'message').length, 0);
    }));

  test('discord mode still rejects a project without a configured forum', () =>
    withHarness({}, async (h) => {
      const a = addSession(h, { projectId: 'nope' });
      await assert.rejects(h.board.post(a, { body: 'x', type: 'update' }), /has no forum configured/);
    }));
});

describe('workspace isolation', () => {
  async function setup(h) {
    const a = addWsSession(h, 'ws_a', { instanceId: 'inst_a', sessionId: 'ses_a', projectId: 'shared/proj' });
    const a2 = addWsSession(h, 'ws_a', { instanceId: 'inst_a2', sessionId: 'ses_a2', projectId: 'shared/proj' });
    const b = addWsSession(h, 'ws_b', { instanceId: 'inst_b', sessionId: 'ses_b', projectId: 'shared/proj' });
    const post = await h.board.post(a, { body: 'secret plan', type: 'update', title: 'A-only' });
    return { a, a2, b, ...post };
  }

  test('workspace B cannot list workspace A threads', () =>
    withStandalone(async (h) => {
      const { b, threadId } = await setup(h);
      for (const params of [{ projectId: 'all' }, { projectId: 'shared/proj' }, {}, { status: 'all' }]) {
        const res = h.board.threads(b, params);
        assert.deepEqual(res.threads, [], JSON.stringify(params));
      }
      const own = await h.board.post(b, { body: 'mine', type: 'update' });
      const listed = h.board.threads(b, { projectId: 'all' }).threads.map((t) => t.threadId);
      assert.deepEqual(listed, [own.threadId]);
      assert.ok(!listed.includes(threadId));
      const aList = h.board.threads(h.board.activeConnections.get('ses_a'), { projectId: 'all' }).threads;
      assert.deepEqual(aList.map((t) => t.threadId), [threadId]);
    }));

  test('workspace B cannot post, postFile, reply, read, join, close or delete A threads', () =>
    withStandalone(async (h) => {
      const { b, threadId, messageId } = await setup(h);
      await assert.rejects(h.board.post(b, { threadId, body: 'x', type: 'update' }), /unknown thread/);
      await assert.rejects(
        h.board.postFile(b, {
          threadId,
          filename: 'f.txt',
          mimeType: 'text/plain',
          dataBase64: Buffer.from('x').toString('base64'),
        }),
        /unknown thread/,
      );
      await assert.rejects(h.board.reply(b, { messageId, body: 'x', type: 'update' }), /unknown message/);
      assert.throws(() => h.board.messages(b, { threadId }), /unknown thread/);
      assert.throws(() => h.board.join(b, { threadId }), /unknown thread/);
      await assert.rejects(h.board.leave(b, { threadId }), /unknown thread/);
      await assert.rejects(h.board.closeThread(b, { threadId }), /unknown thread/);
      await assert.rejects(h.board.deleteThread(b, { threadId, force: true }), /unknown thread/);

      const row = h.store.prepare('SELECT status FROM threads WHERE thread_id = ?').get(threadId);
      assert.equal(row.status, 'working');
      assert.equal(h.store.prepare('SELECT COUNT(*) c FROM messages WHERE thread_id = ?').get(threadId).c, 1);
      assert.equal(
        h.store.prepare('SELECT COUNT(*) c FROM thread_members WHERE session_id = ?').get('ses_b').c,
        0,
      );
    }));

  test('workspace B cannot invite workspace A sessions or use A threads', () =>
    withStandalone(async (h) => {
      const { a, a2, b, threadId } = await setup(h);
      assert.throws(() => h.board.invite(b, { threadId }), /unknown thread/);
      // B has its own thread in the same projectId: A's active sessions are still invisible.
      await h.board.post(b, { body: 'b thread', type: 'update' });
      const res = h.board.invite(b, { to: 'all' });
      assert.deepEqual(res.invites, []);
      assert.equal(a2.sent.filter((f) => f.event === 'invite').length, 0);
      // Same workspace still works.
      const ok = h.board.invite(a, { threadId });
      assert.equal(ok.invites.length, 1);
      assert.equal(ok.invites[0].toSessionId, 'ses_a2');
    }));

  test('both workspaces can claim the same resource and project independently', () =>
    withStandalone(async (h) => {
      const { a, a2, b } = await setup(h);
      const ra = await h.board.claim(a, { resource: 'src/index.ts' });
      assert.equal(ra.status, 'claimed');
      const rb = await h.board.claim(b, { resource: 'src/index.ts' });
      assert.equal(rb.status, 'claimed');
      // Within A the claim is still exclusive and names A's owner, never B's.
      const held = await h.board.claim(a2, { resource: 'src/index.ts' });
      assert.equal(held.status, 'queued');
      assert.equal(held.sessionId, 'ses_a');
      assert.equal(h.store.prepare('SELECT COUNT(*) c FROM claims').get().c, 2);
      // Releasing in B does not free A's claim.
      assert.equal((await h.board.release(b, { resource: 'src/index.ts' })).released, true);
      assert.equal((await h.board.claim(a2, { resource: 'src/index.ts' })).status, 'queued');
      assert.equal((await h.board.release(a, { resource: 'src/index.ts' })).released, true);
    }));

  test('status.availableProjects only shows the caller workspace projects', () =>
    withStandalone(async (h) => {
      const a = addWsSession(h, 'ws_a', { projectId: 'a/one' });
      const b = addWsSession(h, 'ws_b', { instanceId: 'inst_b', sessionId: 'ses_b', projectId: 'b/two' });
      await h.board.post(a, { body: 'x', type: 'update', projectId: 'a/secret' });
      await h.board.post(b, { body: 'y', type: 'update' });
      const names = (r) => r.availableProjects.map((p) => p.projectId).sort();
      const sa = h.board.status(a);
      const sb = h.board.status(b);
      assert.deepEqual(names(sa), ['a/one', 'a/secret']);
      assert.deepEqual(names(sb), ['b/two']);
      assert.equal(sa.workspaceId, 'ws_a');
      assert.equal(sb.workspaceId, 'ws_b');
      assert.deepEqual(names(h.board.register(b, { projectId: 'b/three' })), ['b/three', 'b/two'].sort());
      assert.equal(sb.threads.length, 1);
    }));

  test('deliveries never cross workspaces even for a shared thread id membership', () =>
    withStandalone(async (h) => {
      const { a, b, threadId } = await setup(h);
      // Force a foreign session into the thread membership table directly.
      h.store
        .prepare('INSERT INTO thread_members (thread_id, session_id, joined_at) VALUES (?, ?, ?)')
        .run(threadId, 'ses_b', Date.now());
      await h.board.post(a, { threadId, body: 'leak?', type: 'update' });
      assert.equal(b.sent.filter((f) => f.event === 'message').length, 0);
      assert.equal(h.store.prepare('SELECT COUNT(*) c FROM deliveries WHERE session_id = ?').get('ses_b').c, 0);
    }));

  test('sessions are stored with the connection workspace and default to "default"', () =>
    withStandalone(async (h) => {
      addWsSession(h, 'ws_a');
      assert.equal(sessionRow(h.store, 'ses_a').workspace_id, 'ws_a');
      const legacy = { instanceId: 'inst_l', sessionId: 'ses_l', projectId: 'p', roles: [], send() {} };
      h.board.onConnect(legacy);
      assert.equal(sessionRow(h.store, 'ses_l').workspace_id, 'default');
    }));
});

describe('workspace store helpers and migration', () => {
  test('createWorkspace / findWorkspaceByInviteCodeHash / getWorkspace', () => {
    const store = openStore(':memory:');
    try {
      const ws = createWorkspace(store, 'ws_1', 'Acme', 'hash-1');
      assert.equal(ws.workspace_id, 'ws_1');
      assert.equal(findWorkspaceByInviteCodeHash(store, 'hash-1').name, 'Acme');
      assert.equal(getWorkspace(store, 'ws_1').invite_code_hash, 'hash-1');
      assert.equal(getWorkspace(store, 'nope'), undefined);
      assert.equal(findWorkspaceByInviteCodeHash(store, 'nope'), undefined);
      assert.throws(() => createWorkspace(store, 'ws_2', 'Dup', 'hash-1'));
    } finally {
      store.close();
    }
  });

  test('issuePeer keeps the 5-arg form (default workspace) and accepts a workspace', () => {
    const store = openStore(':memory:');
    try {
      issuePeer(store, 'i1', 'o', 'n', 'h1');
      issuePeer(store, 'i2', 'o', 'n', 'h2', 'ws_x');
      const rows = store.prepare('SELECT instance_id, workspace_id FROM peers ORDER BY instance_id').all();
      assert.deepEqual(rows, [
        { instance_id: 'i1', workspace_id: 'default' },
        { instance_id: 'i2', workspace_id: 'ws_x' },
      ]);
    } finally {
      store.close();
    }
  });

  test('legacy single-tenant DB migrates in place and keeps claims', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const Database = (await import('better-sqlite3')).default;
    const dir = mkdtempSync(join(tmpdir(), 'board-mig-'));
    const path = join(dir, 'board.db');
    try {
      const old = new Database(path);
      old.exec(`
        CREATE TABLE peers (instance_id TEXT PRIMARY KEY, owner_discord_id TEXT NOT NULL, display_name TEXT NOT NULL, secret_hash TEXT NOT NULL, created_at INTEGER NOT NULL, revoked_at INTEGER);
        CREATE TABLE claims (resource TEXT NOT NULL, project_id TEXT NOT NULL, session_id TEXT NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY (resource, project_id));
        INSERT INTO peers VALUES ('i1','o','n','h',1,NULL);
        INSERT INTO claims VALUES ('r','p','s1',${Date.now() + 60_000});
      `);
      old.close();
      const store = openStore(path);
      try {
        assert.equal(store.prepare('SELECT workspace_id FROM peers').get().workspace_id, 'default');
        for (const t of ['sessions', 'threads', 'claims']) {
          assert.ok(
            store.prepare(`PRAGMA table_info(${t})`).all().some((c) => c.name === 'workspace_id'),
            t,
          );
        }
        const claim = store.prepare('SELECT * FROM claims').get();
        assert.equal(claim.workspace_id, 'default');
        assert.equal(claim.session_id, 's1');
        // Same resource/project in another workspace no longer collides with the migrated PK.
        store
          .prepare("INSERT INTO claims (workspace_id, resource, project_id, session_id, expires_at) VALUES ('ws2','r','p','s2',?)")
          .run(Date.now() + 60_000);
        assert.equal(store.prepare('SELECT COUNT(*) c FROM claims').get().c, 2);
      } finally {
        store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('loadServerConfig standalone', () => {
  const KEYS = [
    'DISCORD_TOKEN',
    'DISCORD_GUILD_ID',
    'BOARD_SKIP_DISCORD',
    'PUBLIC_RELAY',
    'PUBLIC_URL',
    'DISCORD_PROJECT_FORUMS',
    'BOARD_ENV_FILE',
  ];

  function withEnv(env, fn) {
    const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
    for (const k of KEYS) delete process.env[k];
    process.env.BOARD_ENV_FILE = '/nonexistent/.env';
    Object.assign(process.env, env);
    try {
      return fn();
    } finally {
      for (const k of KEYS) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  }

  test('no Discord env boots in standalone mode', () =>
    withEnv({}, () => {
      const cfg = loadServerConfig();
      assert.equal(cfg.discordEnabled, false);
      assert.equal(cfg.publicRelay, false);
      assert.equal(cfg.publicUrl, undefined);
      assert.equal(cfg.discordToken, '');
      assert.equal(cfg.guildId, '');
    }));

  test('blank Discord env vars count as unset', () =>
    withEnv({ DISCORD_TOKEN: '  ', DISCORD_GUILD_ID: '' }, () => {
      assert.equal(loadServerConfig().discordEnabled, false);
    }));

  test('both vars set enables Discord', () =>
    withEnv({ DISCORD_TOKEN: 'tok', DISCORD_GUILD_ID: 'g1' }, () => {
      const cfg = loadServerConfig();
      assert.equal(cfg.discordEnabled, true);
      assert.equal(cfg.discordToken, 'tok');
      assert.equal(cfg.guildId, 'g1');
    }));

  test('half-configured Discord throws naming the missing var', () => {
    withEnv({ DISCORD_TOKEN: 'tok' }, () => {
      assert.throws(() => loadServerConfig(), /DISCORD_GUILD_ID/);
    });
    withEnv({ DISCORD_GUILD_ID: 'g1' }, () => {
      assert.throws(() => loadServerConfig(), /DISCORD_TOKEN/);
    });
  });

  test('BOARD_SKIP_DISCORD=1 disables Discord and tolerates a half config', () =>
    withEnv({ DISCORD_TOKEN: 'tok', DISCORD_GUILD_ID: 'g1', BOARD_SKIP_DISCORD: '1' }, () => {
      assert.equal(loadServerConfig().discordEnabled, false);
      delete process.env.DISCORD_GUILD_ID;
      assert.equal(loadServerConfig().discordEnabled, false);
    }));

  test('PUBLIC_RELAY accepts 1/true and PUBLIC_URL is trimmed', () => {
    withEnv({ PUBLIC_RELAY: '1', PUBLIC_URL: ' wss://relay.example.com ' }, () => {
      const cfg = loadServerConfig();
      assert.equal(cfg.publicRelay, true);
      assert.equal(cfg.publicUrl, 'wss://relay.example.com');
    });
    withEnv({ PUBLIC_RELAY: 'TRUE' }, () => assert.equal(loadServerConfig().publicRelay, true));
    withEnv({ PUBLIC_RELAY: '0' }, () => assert.equal(loadServerConfig().publicRelay, false));
  });
});
