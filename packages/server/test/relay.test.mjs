import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';

import { createRelayHandler } from '../dist/http/relay.js';
import { AuthRateLimiter, hashPeerSecret } from '../dist/net/auth.js';

function memoryStore() {
  const workspaces = new Map(); // inviteCodeHash -> workspace
  const peers = [];
  const auditLog = [];
  return {
    workspaces,
    peers,
    auditLog,
    createWorkspace(workspaceId, name, inviteCodeHash) {
      const ws = { workspaceId, name };
      workspaces.set(inviteCodeHash, ws);
      return ws;
    },
    findWorkspaceByInviteCodeHash: (hash) => workspaces.get(hash),
    issuePeer(instanceId, ownerId, displayName, secretHash, workspaceId) {
      peers.push({ instanceId, ownerId, displayName, secretHash, workspaceId });
    },
    audit(actor, action, detail) {
      auditLog.push({ actor, action, detail });
    },
  };
}

async function startRelay(options = {}) {
  const store = memoryStore();
  const handler = createRelayHandler({ store, ...options });
  const server = createServer((req, res) => {
    handler(req, res)
      .then((handled) => {
        if (!handled) {
          res.writeHead(404, { 'content-type': 'text/plain' });
          res.end('not found');
        }
      })
      .catch(() => {
        res.writeHead(500);
        res.end();
      });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    store,
    base,
    close: () => new Promise((resolve) => server.close(resolve)),
    post(path, body, headers = {}) {
      return fetch(base + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      });
    },
  };
}

// fetch() forbids overriding the Host header, so use node:http for that.
function rawPost(base, path, body, headers) {
  return new Promise((resolve, reject) => {
    const url = new URL(base + path);
    const req = httpRequest(
      url,
      { method: 'POST', headers: { 'content-type': 'application/json', ...headers } },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve(JSON.parse(data)));
      },
    );
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

describe('landing page', () => {
  let relay;
  before(async () => {
    relay = await startRelay();
  });
  after(() => relay.close());

  for (const path of ['/', '/index.html', '/?utm=1']) {
    test(`GET ${path} serves hardened Coordinate HTML`, async () => {
      const res = await fetch(relay.base + path);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8');
      assert.equal(res.headers.get('x-frame-options'), 'DENY');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
      const csp = res.headers.get('content-security-policy');
      assert.match(csp, /default-src 'none'/);
      assert.match(csp, /connect-src 'self'/);
      assert.match(csp, /form-action 'self'/);
      const html = await res.text();
      assert.match(html, /Coordinate/);
      assert.match(html, /Real-time Agent to Agent Coordination/);
      assert.match(html, /#?6366f1/);
      assert.match(html, /Create a Workspace/);
      assert.match(html, /Join a Workspace/);
      assert.match(html, /\/api\/workspaces\/join/);
      assert.match(html, /\/health/);
      assert.match(html, /github\.com\/ehfreema\/coordinate/);
      assert.match(html, /install-client\.sh --url/);
    });
  }

  test('inline script never uses innerHTML', async () => {
    const html = await (await fetch(relay.base + '/')).text();
    const script = html.slice(html.indexOf('<script>'), html.indexOf('</script>'));
    assert.ok(script.length > 100);
    assert.doesNotMatch(html, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
    assert.match(script, /textContent/);
  });

  test('HEAD / works, POST / is unhandled', async () => {
    const head = await fetch(relay.base + '/', { method: 'HEAD' });
    assert.equal(head.status, 200);
    const post = await fetch(relay.base + '/', { method: 'POST' });
    assert.equal(post.status, 404);
  });
});

describe('POST /api/workspaces', () => {
  let relay;
  before(async () => {
    relay = await startRelay({ publicUrl: 'https://relay.coordinate.dev' });
  });
  after(() => relay.close());

  test('creates workspace + founder peer, stores only hashes', async () => {
    const res = await relay.post('/api/workspaces', { name: '  Acme  ', displayName: "Alice's agent" });
    assert.equal(res.status, 201);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const body = await res.json();

    assert.match(body.workspaceId, /^ws_[0-9a-f]{16}$/);
    assert.match(body.instanceId, /^inst_[0-9a-f]{12}$/);
    assert.match(body.inviteCode, /^join_[A-Za-z0-9_-]{24}$/);
    assert.ok(body.peerSecret.length >= 40);
    assert.equal(body.name, 'Acme');
    assert.equal(body.serverUrl, 'wss://relay.coordinate.dev/link');

    const { store } = relay;
    const ws = store.workspaces.get(hashPeerSecret(body.inviteCode));
    assert.deepEqual(ws, { workspaceId: body.workspaceId, name: 'Acme' });
    const peer = store.peers.find((p) => p.instanceId === body.instanceId);
    assert.equal(peer.workspaceId, body.workspaceId);
    assert.equal(peer.displayName, "Alice's agent");
    assert.match(peer.ownerId, /^owner_[0-9a-f]{16}$/);
    assert.equal(peer.secretHash, hashPeerSecret(body.peerSecret));

    // plaintext secrets are never persisted anywhere
    const persisted = JSON.stringify([[...store.workspaces.entries()], store.peers, store.auditLog]);
    assert.ok(!persisted.includes(body.peerSecret));
    assert.ok(!persisted.includes(body.inviteCode));

    const actions = store.auditLog.map((a) => a.action);
    assert.ok(actions.includes('workspace:created'));
    assert.ok(actions.includes('peer:issued'));
    assert.ok(store.auditLog.some((a) => a.detail === body.workspaceId));
    assert.ok(store.auditLog.some((a) => a.detail === `${body.instanceId} in ${body.workspaceId}`));
  });

  test('every workspace gets unique ids and secrets', async () => {
    const [a, b] = await Promise.all(
      [1, 2].map((n) => relay.post('/api/workspaces', { name: `T${n}`, displayName: 'x' }).then((r) => r.json())),
    );
    assert.notEqual(a.workspaceId, b.workspaceId);
    assert.notEqual(a.inviteCode, b.inviteCode);
    assert.notEqual(a.peerSecret, b.peerSecret);
  });

  test('non-POST on the API is 405', async () => {
    const res = await fetch(relay.base + '/api/workspaces');
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), 'POST');
  });
});

describe('serverUrl derivation', () => {
  const payload = { name: 'T', displayName: 'A' };

  test('publicUrl: http -> ws, trailing slash and existing /link handled', async () => {
    for (const [publicUrl, expected] of [
      ['http://localhost:8080', 'ws://localhost:8080/link'],
      ['https://relay.example.com:10000/', 'wss://relay.example.com:10000/link'],
      ['https://relay.coordinate.dev/link', 'wss://relay.coordinate.dev/link'],
    ]) {
      const relay = await startRelay({ publicUrl });
      try {
        const body = await (await relay.post('/api/workspaces', payload)).json();
        assert.equal(body.serverUrl, expected);
      } finally {
        await relay.close();
      }
    }
  });

  test('inferred from x-forwarded-proto + host', async () => {
    const relay = await startRelay();
    try {
      const secure = await rawPost(relay.base, '/api/workspaces', payload, {
        'x-forwarded-proto': 'https',
        host: 'relay.example.com',
      });
      assert.equal(secure.serverUrl, 'wss://relay.example.com/link');

      const plain = await (await relay.post('/api/workspaces', payload)).json();
      assert.equal(plain.serverUrl, `ws://${relay.base.replace('http://', '')}/link`);
    } finally {
      await relay.close();
    }
  });
});

describe('POST /api/workspaces/join', () => {
  let relay;
  before(async () => {
    relay = await startRelay({ publicUrl: 'https://relay.coordinate.dev' });
  });
  after(() => relay.close());

  test('valid invite code issues a second peer in the same workspace', async () => {
    const created = await (await relay.post('/api/workspaces', { name: 'Acme', displayName: 'Alice' })).json();
    const res = await relay.post('/api/workspaces/join', {
      inviteCode: `  ${created.inviteCode} `,
      displayName: "Bob's agent",
    });
    assert.equal(res.status, 201);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const joined = await res.json();

    assert.equal(joined.workspaceId, created.workspaceId);
    assert.equal(joined.name, 'Acme');
    assert.equal(joined.serverUrl, 'wss://relay.coordinate.dev/link');
    assert.notEqual(joined.instanceId, created.instanceId);
    assert.notEqual(joined.peerSecret, created.peerSecret);
    assert.equal('inviteCode' in joined, false);

    const peer = relay.store.peers.find((p) => p.instanceId === joined.instanceId);
    assert.equal(peer.workspaceId, created.workspaceId);
    assert.equal(peer.displayName, "Bob's agent");
    assert.equal(peer.secretHash, hashPeerSecret(joined.peerSecret));
    assert.ok(!JSON.stringify(relay.store.peers).includes(joined.peerSecret));
    assert.ok(relay.store.auditLog.some((a) => a.action === 'workspace:joined'));
  });

  test('invalid invite code is 401 and audited', async () => {
    const res = await relay.post('/api/workspaces/join', { inviteCode: 'join_nope', displayName: 'Eve' });
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { error: 'Invalid invite code' });
    assert.ok(relay.store.auditLog.some((a) => a.action === 'workspace:join-failed'));
    assert.equal(relay.store.peers.some((p) => p.displayName === 'Eve'), false);
  });

  test('the peer secret is not an invite code', async () => {
    const created = await (await relay.post('/api/workspaces', { name: 'S', displayName: 'A' })).json();
    const res = await relay.post('/api/workspaces/join', { inviteCode: created.peerSecret, displayName: 'X' });
    assert.equal(res.status, 401);
  });

  test('validation rejects bad input with 400', async () => {
    for (const body of [
      {},
      { inviteCode: '', displayName: 'A' },
      { inviteCode: 'x'.repeat(129), displayName: 'A' },
      { inviteCode: 123, displayName: 'A' },
      { inviteCode: 'join_x', displayName: '' },
      { inviteCode: 'join_x', displayName: 'a\nb' },
    ]) {
      const res = await relay.post('/api/workspaces/join', body);
      assert.equal(res.status, 400, JSON.stringify(body));
    }
  });
});

describe('validation', () => {
  let relay;
  before(async () => {
    relay = await startRelay({ maxRequestsPerWindow: 1000 });
  });
  after(() => relay.close());

  test('rejects empty, whitespace, non-string, oversized and control-char fields', async () => {
    const ok = { name: 'Team', displayName: 'Agent' };
    const bad = [
      {},
      { ...ok, name: '' },
      { ...ok, name: '   ' },
      { ...ok, name: 42 },
      { ...ok, name: 'x'.repeat(65) },
      { ...ok, name: 'a\u0000b' },
      { ...ok, name: 'a\tb' },
      { ...ok, name: 'a\u007fb' },
      { ...ok, displayName: '' },
      { ...ok, displayName: '  ' },
      { ...ok, displayName: null },
      { ...ok, displayName: 'y'.repeat(65) },
      { ...ok, displayName: 'a\nb' },
      { ...ok, displayName: 'a\u001bb' },
      [],
      null,
      'str',
    ];
    for (const body of bad) {
      const res = await relay.post('/api/workspaces', JSON.stringify(body));
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(typeof (await res.json()).error, 'string');
    }
    assert.equal(relay.store.peers.length, 0);
    assert.equal(relay.store.workspaces.size, 0);
  });

  test('accepts boundary lengths (64 chars)', async () => {
    const res = await relay.post('/api/workspaces', { name: 'n'.repeat(64), displayName: 'd'.repeat(64) });
    assert.equal(res.status, 201);
  });

  test('invalid JSON is 400', async () => {
    for (const body of ['{not json', '', '{"name":']) {
      const res = await relay.post('/api/workspaces', body);
      assert.equal(res.status, 400, body);
    }
  });

  test('bodies over 16 KiB are 400, 16 KiB itself is allowed', async () => {
    const big = JSON.stringify({ name: 'T', displayName: 'A', pad: 'x'.repeat(17 * 1024) });
    const res = await relay.post('/api/workspaces', big);
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /too large/i);

    const padLength = 16 * 1024 - JSON.stringify({ name: 'T', displayName: 'A', pad: '' }).length;
    const exact = JSON.stringify({ name: 'T', displayName: 'A', pad: 'x'.repeat(padLength) });
    assert.equal(Buffer.byteLength(exact), 16 * 1024);
    assert.equal((await relay.post('/api/workspaces', exact)).status, 201);
  });

  test('chunked oversized bodies are 400', async () => {
    const res = await fetch(relay.base + '/api/workspaces', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: new ReadableStream({
        start(controller) {
          const chunk = new TextEncoder().encode('x'.repeat(4096));
          for (let i = 0; i < 6; i++) controller.enqueue(chunk);
          controller.close();
        },
      }),
      duplex: 'half',
    });
    assert.equal(res.status, 400);
  });
});

describe('rate limiting', () => {
  test('429 after exceeding maxRequestsPerWindow, per IP', async () => {
    const relay = await startRelay({ maxRequestsPerWindow: 3 });
    try {
      const payload = { name: 'T', displayName: 'A' };
      for (let i = 0; i < 3; i++) {
        assert.equal((await relay.post('/api/workspaces', payload)).status, 201);
      }
      const limited = await relay.post('/api/workspaces', payload);
      assert.equal(limited.status, 429);
      assert.deepEqual(await limited.json(), {
        error: 'Too many requests. Please wait a few minutes and try again.',
      });
      assert.equal(relay.store.workspaces.size, 3);

      // join shares the same per-IP budget
      assert.equal((await relay.post('/api/workspaces/join', { inviteCode: 'x', displayName: 'A' })).status, 429);

      // a different client IP (via x-forwarded-for first token) has its own budget
      const other = await relay.post('/api/workspaces', payload, { 'x-forwarded-for': '203.0.113.7, 10.0.0.1' });
      assert.equal(other.status, 201);
      // ...and that IP is counted, not the proxy
      for (let i = 0; i < 2; i++) {
        await relay.post('/api/workspaces', payload, { 'x-forwarded-for': '203.0.113.7' });
      }
      assert.equal(
        (await relay.post('/api/workspaces', payload, { 'x-forwarded-for': '203.0.113.7' })).status,
        429,
      );
    } finally {
      await relay.close();
    }
  });

  test('invalid requests and failed joins count against the limit', async () => {
    const relay = await startRelay({ maxRequestsPerWindow: 3 });
    try {
      for (let i = 0; i < 3; i++) {
        assert.equal((await relay.post('/api/workspaces/join', { inviteCode: 'bad', displayName: 'A' })).status, 401);
      }
      assert.equal((await relay.post('/api/workspaces/join', { inviteCode: 'bad', displayName: 'A' })).status, 429);
    } finally {
      await relay.close();
    }
  });

  test('default is 20 per window; injected limiter is honored', async () => {
    const relay = await startRelay();
    try {
      for (let i = 0; i < 20; i++) {
        assert.equal((await relay.post('/api/workspaces', '{')).status, 400);
      }
      assert.equal((await relay.post('/api/workspaces', '{')).status, 429);
    } finally {
      await relay.close();
    }

    const limiter = new AuthRateLimiter(1, 60_000);
    const injected = await startRelay({ rateLimiter: limiter, maxRequestsPerWindow: 999 });
    try {
      assert.equal((await injected.post('/api/workspaces', { name: 'a', displayName: 'b' })).status, 201);
      assert.equal((await injected.post('/api/workspaces', { name: 'a', displayName: 'b' })).status, 429);
    } finally {
      await injected.close();
    }
  });

  test('window expiry frees the limit', async () => {
    const relay = await startRelay({ maxRequestsPerWindow: 1, windowMs: 80 });
    try {
      const payload = { name: 'T', displayName: 'A' };
      assert.equal((await relay.post('/api/workspaces', payload)).status, 201);
      assert.equal((await relay.post('/api/workspaces', payload)).status, 429);
      await new Promise((resolve) => setTimeout(resolve, 120));
      assert.equal((await relay.post('/api/workspaces', payload)).status, 201);
    } finally {
      await relay.close();
    }
  });
});

describe('unhandled routes', () => {
  test('other paths fall through (handler returns false)', async () => {
    const relay = await startRelay();
    try {
      for (const path of ['/nope', '/api', '/api/workspaces/x', '/link', '/health']) {
        const res = await fetch(relay.base + path);
        assert.equal(res.status, 404, path);
        assert.equal(await res.text(), 'not found');
      }
    } finally {
      await relay.close();
    }
  });

  test('handler return values', async () => {
    const handler = createRelayHandler({ store: memoryStore() });
    const fake = (url, method = 'GET') => ({ url, method, headers: {}, socket: {} });
    assert.equal(await handler(fake('/something'), {}), false);
  });

  test('/health is served only when getHealth is provided', async () => {
    const health = { ok: true, mode: 'multi-tenant', discord: false, publicRelay: true };
    const relay = await startRelay({ getHealth: () => health });
    try {
      const res = await fetch(relay.base + '/health');
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), health);
    } finally {
      await relay.close();
    }
  });
});
