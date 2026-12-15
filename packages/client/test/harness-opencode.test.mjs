import { afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { adapter } from '../dist/cli/harness/opencode.js';

const MCP = 'http://127.0.0.1:4321/mcp';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(condition, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await sleep(10);
  }
}

let home;
let logs;
let calls;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'opencode-test-'));
  logs = [];
  calls = [];
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function makeCtx(over = {}) {
  const { tool = 'ok', output = 'opencode v2.5.1', ...rest } = over;
  return {
    mcpUrl: MCP,
    port: 4321,
    hookScript: '/opt/coordinate/packages/client/dist/cli/hook.js',
    nodeBin: '/usr/local/bin/node',
    home,
    noHooks: false,
    async run(command, args) {
      calls.push([command, ...args]);
      if (tool === 'missing') return { status: 'missing', output: '' };
      return { status: 'ok', output };
    },
    log: (line) => logs.push(line),
    ...rest,
  };
}

const cfgDir = () => join(home, '.config', 'opencode');
const cfgFile = (name = 'opencode.json') => join(cfgDir(), name);
const pluginFile = () => join(cfgDir(), 'plugins', 't3-board.js');
const readJson = (file = cfgFile()) => JSON.parse(readFileSync(file, 'utf8'));
const baks = (dir) => (existsSync(dir) ? readdirSync(dir).filter((f) => f.includes('.bak-')) : []);
const seed = (name, content) => {
  mkdirSync(cfgDir(), { recursive: true });
  writeFileSync(cfgFile(name), content);
};

describe('OpenCode adapter', () => {
  test('binary missing: silent, writes nothing', async () => {
    await adapter.wire(makeCtx({ tool: 'missing' }));
    assert.deepEqual(logs, []);
    assert.equal(existsSync(join(home, '.config')), false);
    assert.deepEqual(calls[0], ['opencode', '--version']);
  });

  test('binary only under ~/.opencode/bin still counts', async () => {
    mkdirSync(join(home, '.opencode', 'bin'), { recursive: true });
    writeFileSync(join(home, '.opencode', 'bin', 'opencode'), '');
    await adapter.wire(makeCtx({ tool: 'missing' }));
    assert.equal(readJson().mcp['t3-board'].url, MCP);
    assert.ok(existsSync(pluginFile()));
  });

  test('fresh install: MCP entry and plugin with the port baked in', async () => {
    await adapter.wire(makeCtx({ port: 4777, mcpUrl: 'http://127.0.0.1:4777/mcp' }));
    assert.deepEqual(readJson().mcp['t3-board'], { type: 'remote', url: 'http://127.0.0.1:4777/mcp', enabled: true });
    const plugin = readFileSync(pluginFile(), 'utf8');
    assert.match(plugin, /^const PORT = 4777;/m);
    assert.doesNotMatch(plugin, /4321/);
    assert.deepEqual(baks(cfgDir()), []);
    assert.ok(logs.every((l) => l.startsWith('  ✓ ')), logs.join('\n'));
    assert.equal(logs.length, 2);
  });

  test('merge preserves other config and backs it up once', async () => {
    const original = {
      $schema: 'https://opencode.ai/config.json',
      model: 'x/y',
      providers: { p: { settings: { baseURL: 'http://h' } } },
      mcp: { blender: { type: 'local', command: ['b'], enabled: true } },
    };
    seed('opencode.json', JSON.stringify(original));
    await adapter.wire(makeCtx());
    const cfg = readJson();
    assert.deepEqual(cfg.mcp.blender, original.mcp.blender);
    assert.equal(cfg.model, 'x/y');
    assert.deepEqual(cfg.providers, original.providers);
    assert.equal(cfg.mcp['t3-board'].url, MCP);
    const [bak] = baks(cfgDir());
    assert.deepEqual(JSON.parse(readFileSync(join(cfgDir(), bak), 'utf8')), original);
    assert.ok(logs.some((l) => l.includes('Backup:')));
  });

  test('uses the mcp.servers layout when the config already has one', async () => {
    seed('opencode.json', JSON.stringify({ mcp: { servers: { other: { type: 'remote', url: 'http://x/mcp' } } } }));
    await adapter.wire(makeCtx());
    const cfg = readJson();
    assert.deepEqual(cfg.mcp.servers['t3-board'], { type: 'remote', url: MCP });
    assert.equal(cfg.mcp['t3-board'], undefined);
    assert.ok(cfg.mcp.servers.other);
  });

  test('idempotent: second run changes nothing and adds no backups', async () => {
    seed('opencode.json', JSON.stringify({ model: 'a/b' }));
    await adapter.wire(makeCtx());
    const cfgBefore = readFileSync(cfgFile(), 'utf8');
    const pluginBefore = readFileSync(pluginFile(), 'utf8');
    const mtimes = [statSync(cfgFile()).mtimeMs, statSync(pluginFile()).mtimeMs];
    const baksBefore = baks(cfgDir());
    logs.length = 0;
    await sleep(15);
    await adapter.wire(makeCtx());
    assert.equal(readFileSync(cfgFile(), 'utf8'), cfgBefore);
    assert.equal(readFileSync(pluginFile(), 'utf8'), pluginBefore);
    assert.deepEqual([statSync(cfgFile()).mtimeMs, statSync(pluginFile()).mtimeMs], mtimes);
    assert.deepEqual(baks(cfgDir()), baksBefore);
    assert.equal(baks(join(cfgDir(), 'plugins')).length, 0);
    assert.equal(logs.length, 2);
    assert.ok(logs.every((l) => /already/.test(l)), logs.join('\n'));
  });

  test('a stale url is repaired in place', async () => {
    seed('opencode.json', JSON.stringify({ mcp: { 't3-board': { type: 'remote', url: 'http://127.0.0.1:9999/mcp', enabled: false } } }));
    await adapter.wire(makeCtx());
    assert.deepEqual(readJson().mcp['t3-board'], { type: 'remote', url: MCP, enabled: false });
  });

  test('JSONC / unparseable config is left untouched with a manual snippet', async () => {
    const jsonc = '{\n  // my notes\n  "model": "a/b",\n}\n';
    seed('opencode.json', jsonc);
    await adapter.wire(makeCtx());
    assert.equal(readFileSync(cfgFile(), 'utf8'), jsonc);
    assert.deepEqual(baks(cfgDir()), []);
    const text = logs.join('\n');
    assert.match(text, /! .*opencode\.json .*left untouched/);
    assert.match(text, /"t3-board"/);
    assert.match(text, /"url": "http:\/\/127\.0\.0\.1:4321\/mcp"/);
  });

  test('opencode.jsonc that is plain JSON is merged when it is the only config', async () => {
    seed('opencode.jsonc', '{"$schema":"https://opencode.ai/config.json"}');
    await adapter.wire(makeCtx());
    assert.equal(existsSync(cfgFile()), false);
    assert.equal(readJson(cfgFile('opencode.jsonc')).mcp['t3-board'].url, MCP);
  });

  test('wrongly shaped mcp key is not rewritten', async () => {
    seed('opencode.json', '{"mcp":[1]}');
    await adapter.wire(makeCtx());
    assert.equal(readFileSync(cfgFile(), 'utf8'), '{"mcp":[1]}');
    assert.match(logs.join('\n'), /unexpected "mcp" shape/);
  });

  test('--no-hooks: MCP only, no plugin', async () => {
    await adapter.wire(makeCtx({ noHooks: true }));
    assert.equal(readJson().mcp['t3-board'].url, MCP);
    assert.equal(existsSync(join(cfgDir(), 'plugins')), false);
  });

  test('plugin: foreign file of the same name is backed up, our older copy is upgraded without a backup', async () => {
    mkdirSync(join(cfgDir(), 'plugins'), { recursive: true });
    writeFileSync(pluginFile(), 'export default { id: "mine" };\n');
    await adapter.wire(makeCtx());
    const dir = join(cfgDir(), 'plugins');
    const [bak] = baks(dir);
    assert.equal(readFileSync(join(dir, bak), 'utf8'), 'export default { id: "mine" };\n');
    assert.match(readFileSync(pluginFile(), 'utf8'), /t3-board:port/);

    writeFileSync(pluginFile(), readFileSync(pluginFile(), 'utf8').replace('4321', '1111'));
    await adapter.wire(makeCtx());
    assert.match(readFileSync(pluginFile(), 'utf8'), /^const PORT = 4321;/m);
    assert.equal(baks(dir).length, 1);
  });

  test('OpenCode 1.x: MCP only with a warning', async () => {
    await adapter.wire(makeCtx({ output: '1.15.5' }));
    assert.equal(readJson().mcp['t3-board'].url, MCP);
    assert.equal(existsSync(pluginFile()), false);
    assert.ok(logs.some((l) => l.startsWith('  ! ') && l.includes('2.x')));
  });

  test('never throws on an unwritable config', async () => {
    mkdirSync(cfgFile(), { recursive: true }); // opencode.json is a directory
    await adapter.wire(makeCtx());
    assert.ok(logs.some((l) => l.startsWith('  ! ')));
    assert.ok(existsSync(pluginFile()));
  });
});

// --- the installed plugin, in-process, against a real local fake daemon ---

function startFakeDaemon() {
  const state = { queue: [], drains: [], drainBodies: [], sse: new Set(), connects: 0, down: false };
  const server = createServer((req, res) => {
    if (req.url === '/api/events') {
      state.connects += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: ready\ndata: {"ok":true}\n\n');
      state.sse.add(res);
      req.on('close', () => state.sse.delete(res));
      return;
    }
    if (req.url === '/api/inbox/drain' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        state.drainBodies.push(JSON.parse(body));
        const items = state.queue;
        state.queue = [];
        state.drains.push(items.length);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ count: items.length, messages: items, invites: [], formatted: items.map((m) => `MSG ${m.id}: ${m.body}`).join('\n\n') }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  state.push = (message) => {
    state.queue.push(message);
    for (const res of state.sse) res.write(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
  };
  state.dropStreams = () => { for (const res of [...state.sse]) res.destroy(); state.sse.clear(); };
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    state.port = server.address().port;
    state.close = () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); });
    resolve(state);
  }));
}

function makePluginCtx() {
  const hooks = {};
  const queue = [];
  let waiting; // resolver of the pending next() call
  const ctx = {
    prompts: [],
    listCalls: 0,
    sessions: [],
    hooks,
    tool: { hook: async (name, fn) => { hooks[name] = fn; return { dispose() {} }; } },
    session: {
      prompt: async (args) => { ctx.prompts.push(args); },
      list: async () => { ctx.listCalls += 1; return { data: ctx.sessions }; },
    },
    event: {
      subscribe({ signal }) {
        signal?.addEventListener('abort', () => { waiting?.({ done: true }); waiting = undefined; }, { once: true });
        return {
          [Symbol.asyncIterator]: () => ({
            next: () => (queue.length
              ? Promise.resolve({ value: queue.shift(), done: false })
              : new Promise((resolve) => { waiting = resolve; })),
          }),
        };
      },
    },
    emit(type, sessionID) {
      const event = { type, data: { sessionID } };
      if (waiting) { const resolve = waiting; waiting = undefined; resolve({ value: event, done: false }); } else queue.push(event);
    },
  };
  return ctx;
}

async function installPlugin(port) {
  await adapter.wire(makeCtx({ port, mcpUrl: `http://127.0.0.1:${port}/mcp` }));
  const mod = await import(`${pathToFileURL(pluginFile()).href}?t=${Math.random()}`);
  return mod.default;
}

describe('OpenCode plugin', () => {
  let daemon;
  let cleanups;
  beforeEach(async () => {
    daemon = await startFakeDaemon();
    cleanups = [];
  });
  afterEach(async () => {
    for (const fn of cleanups) await fn();
    await daemon.close();
  });

  async function load(port = daemon.port) {
    const plugin = await installPlugin(port);
    const ctx = makePluginCtx();
    cleanups.push(await plugin.setup(ctx));
    return { plugin, ctx };
  }

  test('exports a v2 plugin object', async () => {
    const { plugin } = await load();
    assert.equal(plugin.id, 't3-board');
    assert.equal(typeof plugin.setup, 'function');
  });

  test('tool.execute.after appends drained messages to the tool result and acks', async () => {
    const { ctx } = await load();
    daemon.queue.push({ id: 'm1', body: 'hello from peer' });
    const event = { tool: 'shell', sessionID: 's1', status: 'completed', result: { output: { x: 1 }, content: [{ type: 'text', text: 'orig' }] } };
    await ctx.hooks['execute.after'](event);
    assert.equal(event.result.content.length, 2);
    assert.equal(event.result.content[0].text, 'orig');
    assert.match(event.result.content[1].text, /MSG m1: hello from peer/);
    assert.deepEqual(event.result.output, { x: 1 });
    assert.deepEqual(daemon.drainBodies, [{ ack: true }]);

    const again = { sessionID: 's1', status: 'completed', result: { content: [{ type: 'text', text: 'orig' }] } };
    await ctx.hooks['execute.after'](again);
    assert.equal(again.result.content.length, 1, 'empty inbox leaves the result alone');
  });

  test('tool.execute.after skips failed tool calls without draining', async () => {
    const { ctx } = await load();
    daemon.queue.push({ id: 'm1', body: 'x' });
    const event = { sessionID: 's1', status: 'error', error: { message: 'boom' } };
    await ctx.hooks['execute.after'](event);
    assert.deepEqual(daemon.drains, []);
    assert.equal(daemon.queue.length, 1);
  });

  test('an SSE message wakes the last active idle session exactly once (deduped)', async () => {
    const { ctx } = await load();
    await waitFor(() => daemon.sse.size === 1);
    ctx.emit('session.execution.started', 's1');
    ctx.emit('session.execution.succeeded', 's1');
    await sleep(30);
    daemon.push({ id: 'm1', body: 'wake up' });
    await waitFor(() => ctx.prompts.length === 1);
    assert.equal(ctx.prompts[0].sessionID, 's1');
    assert.match(ctx.prompts[0].text, /MSG m1: wake up/);
    for (const res of daemon.sse) res.write(`event: message\ndata: ${JSON.stringify({ id: 'm1', body: 'wake up' })}\n\n`);
    await sleep(150);
    assert.equal(ctx.prompts.length, 1);
  });

  test('a busy session is not injected into; messages are picked up when it finishes', async () => {
    const { ctx } = await load();
    await waitFor(() => daemon.sse.size === 1);
    ctx.emit('session.execution.started', 's1');
    await sleep(30);
    daemon.push({ id: 'm2', body: 'while busy' });
    await sleep(150);
    assert.equal(ctx.prompts.length, 0);
    assert.deepEqual(daemon.drains, [], 'busy: nothing drained either');
    ctx.emit('session.execution.succeeded', 's1');
    await waitFor(() => ctx.prompts.length === 1);
    assert.match(ctx.prompts[0].text, /while busy/);
  });

  test('a message already delivered mid-turn does not wake the session again', async () => {
    const { ctx } = await load();
    await waitFor(() => daemon.sse.size === 1);
    ctx.emit('session.execution.started', 's1');
    await sleep(30);
    daemon.push({ id: 'm3', body: 'mid' });
    await ctx.hooks['execute.after']({ sessionID: 's1', status: 'completed', result: { content: [] } });
    ctx.emit('session.execution.succeeded', 's1');
    await sleep(150);
    assert.equal(ctx.prompts.length, 0);
  });

  test('cold start falls back to the newest listed session', async () => {
    const { ctx } = await load();
    ctx.sessions = [{ id: 'newest' }, { id: 'older' }];
    await waitFor(() => daemon.sse.size === 1);
    daemon.push({ id: 'm4', body: 'cold' });
    await waitFor(() => ctx.prompts.length === 1);
    assert.equal(ctx.prompts[0].sessionID, 'newest');
  });

  test('reconnects the event stream after the daemon drops it', async () => {
    const { ctx } = await load();
    ctx.emit('session.execution.succeeded', 's1');
    await waitFor(() => daemon.connects === 1);
    daemon.dropStreams();
    await waitFor(() => daemon.connects === 2, 5000);
    daemon.push({ id: 'm5', body: 'after reconnect' });
    await waitFor(() => ctx.prompts.length === 1);
  });

  test('fail-open: daemon down never throws and leaves tool results alone', async () => {
    const port = daemon.port;
    await daemon.close();
    const plugin = await installPlugin(port);
    const ctx = makePluginCtx();
    const cleanup = await plugin.setup(ctx);
    const event = { sessionID: 's1', status: 'completed', result: { content: [{ type: 'text', text: 'orig' }] } };
    await ctx.hooks['execute.after'](event);
    assert.equal(event.result.content.length, 1);
    ctx.emit('session.execution.succeeded', 's1');
    await sleep(100);
    assert.equal(ctx.prompts.length, 0);
    assert.equal(typeof cleanup, 'function');
    cleanup();
    daemon = await startFakeDaemon(); // so afterEach can close something
  });

  test('fail-open: a throwing session.prompt does not break anything', async () => {
    const { ctx } = await load();
    ctx.session.prompt = async () => { throw new Error('nope'); };
    ctx.emit('session.execution.succeeded', 's1');
    await waitFor(() => daemon.sse.size === 1);
    daemon.push({ id: 'm6', body: 'x' });
    await waitFor(() => daemon.drains.length >= 1);
    daemon.push({ id: 'm7', body: 'y' }); // busy flag was released, so the next message is tried again
    await waitFor(() => daemon.drains.length >= 2);
  });
});

// --- real OpenCode, opt-in: needs the opencode binary and network access to its built-in free model ---

describe('OpenCode real end-to-end', { skip: process.env.T3_E2E_OPENCODE !== '1' }, () => {
  test('installed plugin loads in opencode 2.x and injects a queued message into a tool result', async () => {
    const bin = join(process.env.HOME ?? '', '.opencode', 'bin', 'opencode');
    const sandbox = mkdtempSync(join(tmpdir(), 'opencode-e2e-'));
    const daemon = await startFakeDaemon();
    try {
      await adapter.wire(makeCtx({ home: sandbox, port: daemon.port, mcpUrl: `http://127.0.0.1:${daemon.port}/mcp` }));
      daemon.queue.push({ id: 'e2e-1', body: 'CANARY-E2E' });
      const work = join(sandbox, 'work');
      mkdirSync(work);
      const out = await new Promise((resolve) => {
        const env = { ...process.env, HOME: sandbox, XDG_CONFIG_HOME: join(sandbox, '.config'), XDG_DATA_HOME: join(sandbox, 'data'), XDG_CACHE_HOME: join(sandbox, 'cache'), XDG_STATE_HOME: join(sandbox, 'state') };
        const child = spawn(bin, ['run', '--standalone', '--auto', 'Run the shell command: echo hi. Then quote any extra lines in the tool result.'], { cwd: work, env, stdio: ['ignore', 'pipe', 'pipe'] });
        let text = '';
        child.stdout.on('data', (c) => { text += c; });
        const timer = setTimeout(() => child.kill('SIGKILL'), 120_000);
        child.on('close', () => { clearTimeout(timer); resolve(text); });
      });
      assert.ok(daemon.drains.some((n) => n > 0), 'plugin drained the daemon inbox');
      assert.match(out, /CANARY-E2E/);
    } finally {
      await daemon.close();
      rmSync(sandbox, { recursive: true, force: true });
    }
  });
});
