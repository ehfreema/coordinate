import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';

import { startMcpServer, timelineFromMessages } from '../dist/mcp/server.js';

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

function makeTimelineLink() {
  const link = {
    connected: true,
    sessionInfo: null,
    calls: [],
    async rpc(method, params) {
      link.calls.push({ method, params });
      if (method === 'timeline') {
        return {
          threadId: params.threadId,
          title: 'T',
          participants: [{ displayName: 'Alice', live: true }],
          events: [
            { id: 1, kind: 'join', threadId: params.threadId, createdAt: 1, actor: { kind: 'agent', name: 'Alice' } },
            {
              id: 2,
              kind: 'message',
              threadId: params.threadId,
              createdAt: 2,
              actor: { kind: 'agent', name: 'Alice' },
              message: { id: 'm1', body: 'hi' },
            },
          ],
          hasMore: false,
          nextBefore: null,
        };
      }
      throw new Error(`unexpected rpc ${method}`);
    },
  };
  return link;
}

function makeLegacyLink() {
  const link = {
    connected: true,
    sessionInfo: null,
    calls: [],
    async rpc(method, params) {
      link.calls.push({ method, params });
      if (method === 'timeline') throw new Error('method timeline is not implemented yet');
      if (method === 'messages') {
        return {
          threadId: params.threadId,
          messages: [
            { id: 'm1', threadId: params.threadId, createdAt: 10, from: { kind: 'agent', name: 'Alice', instanceId: 'inst_a' }, body: 'hello' },
            { id: 'm2', threadId: params.threadId, createdAt: 20, from: { kind: 'human', name: 'Pat' }, body: 'hi' },
          ],
        };
      }
      throw new Error(`unexpected rpc ${method}`);
    },
  };
  return link;
}

describe('GET /api/timeline', () => {
  test('forwards threadId, limit and before to the timeline RPC', async () => {
    const link = makeTimelineLink();
    const port = await getFreePort();
    const handle = await startMcpServer({ port, link });
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/timeline?threadId=t1&limit=5&before=9`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.events.length, 2);
      assert.equal(body.events[0].kind, 'join');
      assert.deepEqual(link.calls, [{ method: 'timeline', params: { threadId: 't1', limit: 5, before: 9 } }]);

      const bad = await fetch(`http://127.0.0.1:${port}/api/timeline`);
      assert.equal(bad.status, 400);
      assert.deepEqual(await bad.json(), { error: 'threadId is required' });
    } finally {
      await handle.close();
    }
  });

  test('falls back to messages on relays without the timeline RPC', async () => {
    const link = makeLegacyLink();
    const port = await getFreePort();
    const handle = await startMcpServer({ port, link });
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/timeline?threadId=t9`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.deepEqual(body.events.map((e) => e.kind), ['message', 'message']);
      assert.deepEqual(body.participants.map((p) => p.displayName), ['Alice', 'Pat']);
      assert.equal(body.hasMore, false);
      assert.ok(link.calls.some((c) => c.method === 'messages'));
    } finally {
      await handle.close();
    }
  });

  test('503s without a link', async () => {
    const port = await getFreePort();
    const handle = await startMcpServer({ port });
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/timeline?threadId=t1`);
      assert.equal(res.status, 503);
      await res.text();
    } finally {
      await handle.close();
    }
  });

  test('timelineFromMessages synthesises events and participants', () => {
    const out = timelineFromMessages({
      threadId: 't1',
      messages: [
        { id: 'm1', threadId: 't1', createdAt: 1, from: { kind: 'agent', name: 'A', instanceId: 'i1' }, body: 'x' },
        { id: 'm2', threadId: 't1', createdAt: 2, from: { kind: 'agent', name: 'A', instanceId: 'i1' }, body: 'y' },
      ],
    });
    assert.equal(out.events.length, 2);
    assert.equal(out.participants.length, 1);
    assert.equal(out.participants[0].live, false);
    assert.deepEqual(timelineFromMessages(null).events, []);
  });
});
