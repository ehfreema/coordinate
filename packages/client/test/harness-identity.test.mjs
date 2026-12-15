import { afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { harnessDisplayName, startMcpServer } from '../dist/mcp/server.js';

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

// ------------------------------------------------------------- mapping

describe('harnessDisplayName', () => {
  test('maps known MCP clientInfo names to display names', () => {
    assert.equal(harnessDisplayName('claude-code'), 'Claude Code');
    assert.equal(harnessDisplayName('codex'), 'Codex');
    assert.equal(harnessDisplayName('codex-mcp-client'), 'Codex');
    assert.equal(harnessDisplayName('opencode'), 'OpenCode');
    assert.equal(harnessDisplayName('antigravity'), 'Antigravity');
    assert.equal(harnessDisplayName('agy'), 'Antigravity');
    assert.equal(harnessDisplayName('t3-code'), 'T3 Code');
    assert.equal(harnessDisplayName('Claude-Code'), 'Claude Code');
  });

  test('passes unknown names through sanitized; rejects junk', () => {
    assert.equal(harnessDisplayName('  some agent  '), 'some agent');
    assert.equal(harnessDisplayName(''), undefined);
    assert.equal(harnessDisplayName('   '), undefined);
    assert.equal(harnessDisplayName(undefined), undefined);
    assert.equal(harnessDisplayName(42), undefined);
    assert.equal(harnessDisplayName(null), undefined);
    const long = harnessDisplayName('x'.repeat(200));
    assert.equal(long.length, 64);
    assert.ok(!harnessDisplayName('a\nb\u0007c').includes('\n'));
  });
});

// ------------------------------------------------------------- capture over MCP

let port;
let handle;
let calls;
let workspace;

beforeEach(async () => {
  port = await getFreePort();
  workspace = mkdtempSync(join(tmpdir(), 'harness-identity-ws-'));
  calls = [];
  const link = {
    connected: true,
    sessionInfo: undefined,
    updateProject() {},
    async rpc(method, params) {
      calls.push({ method, params });
      if (method === 'post') return { threadId: 'thr_1', messageId: 'msg_1' };
      return { sessionId: 'ses_1', instanceId: 'inst_1', projectId: 'p' };
    },
  };
  handle = await startMcpServer({ port, link });
});
afterEach(async () => {
  await handle.close();
  rmSync(workspace, { recursive: true, force: true });
});

let nextId = 0;
async function mcpPost(body, sessionId) {
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text };
}

function rpcResult(text, id) {
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice('data:'.length).trim();
    if (!data) continue;
    const parsed = JSON.parse(data);
    if (parsed.id === id) return parsed;
  }
  return JSON.parse(text);
}

/** Full MCP lifecycle: initialize (captures clientInfo) -> initialized -> tools/call. */
async function callToolWithClient(clientInfoName, tool, args) {
  const initId = ++nextId;
  const init = await mcpPost({
    jsonrpc: '2.0',
    id: initId,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: clientInfoName, version: '9.9.9' },
    },
  });
  assert.equal(init.status, 200, init.text);
  const sessionId = init.headers.get('mcp-session-id');
  assert.ok(sessionId, 'stateful session id issued');
  const note = await mcpPost({ jsonrpc: '2.0', method: 'notifications/initialized' }, sessionId);
  assert.ok(note.status < 300, note.text);

  const callId = ++nextId;
  const call = await mcpPost(
    { jsonrpc: '2.0', id: callId, method: 'tools/call', params: { name: tool, arguments: args } },
    sessionId,
  );
  assert.equal(call.status, 200, call.text);
  const parsed = rpcResult(call.text, callId);
  assert.equal(parsed.error, undefined, JSON.stringify(parsed));
  return parsed;
}

describe('per-session harness capture', () => {
  test('board_register/board_post carry the mapped harness', async () => {
    await callToolWithClient('codex-mcp-client', 'board_register', { workspacePath: workspace });
    const reg = calls.find((c) => c.method === 'register');
    assert.equal(reg.params.harness, 'Codex');

    await callToolWithClient('claude-code', 'board_post', {
      threadId: 'thr_1',
      type: 'fyi',
      body: 'hello',
    });
    const post = calls.find((c) => c.method === 'post');
    assert.equal(post.params.harness, 'Claude Code');
  });

  test('unknown client names pass through; separate sessions keep their own harness', async () => {
    await callToolWithClient('my-agent', 'board_register', { workspacePath: workspace });
    await callToolWithClient('t3-code', 'board_register', { workspacePath: workspace });
    const harnesses = calls.filter((c) => c.method === 'register').map((c) => c.params.harness);
    assert.deepEqual(harnesses, ['my-agent', 'T3 Code']);
  });

  test('bare tools/call without initialize still works and sends no harness', async () => {
    const id = ++nextId;
    const res = await mcpPost({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name: 'board_post', arguments: { threadId: 't', type: 'fyi', body: 'bare' } },
    });
    assert.equal(res.status, 200, res.text);
    const post = calls.find((c) => c.method === 'post');
    assert.ok(post);
    assert.equal('harness' in post.params, false);
  });

  test('unknown session id is rejected', async () => {
    const res = await mcpPost(
      { jsonrpc: '2.0', id: ++nextId, method: 'tools/list', params: {} },
      'no-such-session',
    );
    assert.equal(res.status, 404);
  });
});
