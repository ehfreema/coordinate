import { afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { adapter } from '../dist/cli/harness/antigravity.js';

const NODE = '/usr/local/bin/node';
const HOOK = new URL('../dist/cli/hook.js', import.meta.url).pathname;
const WRAPPER = new URL('../assets/antigravity/hook.mjs', import.meta.url).pathname;
const MCP = 'http://127.0.0.1:4321/mcp';

let home;
let calls;
let logs;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'agy-test-'));
  calls = [];
  logs = [];
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const MCP_FILE = () => join(home, '.gemini', 'config', 'mcp_config.json');
const HOOKS_FILE = () => join(home, '.gemini', 'config', 'hooks.json');
const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
const backups = () => readdirSync(join(home, '.gemini', 'config')).filter((f) => f.includes('.bak-'));
const seed = (file, text, mode) => {
  mkdirSync(join(home, '.gemini', 'config'), { recursive: true });
  writeFileSync(file, text, { mode });
  if (mode) chmodSync(file, mode);
};

/** Fake `agy`: `mcp add` upserts into the shared config the way the real CLI does (verified against agy 1.5.24). */
function fakeAgy(addBehaviour = 'ok') {
  return async (command, args) => {
    calls.push([command, ...args]);
    if (addBehaviour === 'missing') return { status: 'missing', output: '' };
    if (addBehaviour === 'failed') return { status: 'failed', output: '' };
    if (args[0] === 'mcp' && args[1] === 'add') {
      if (addBehaviour === 'add-fails') return { status: 'failed', output: 'boom' };
      const file = MCP_FILE();
      const cfg = existsSync(file) && readFileSync(file, 'utf8').trim() ? read(file) : {};
      cfg.mcpServers ??= {};
      cfg.mcpServers[args[args.length - 2]] = { disabled: false, serverUrl: args[args.length - 1] };
      mkdirSync(join(home, '.gemini', 'config'), { recursive: true });
      writeFileSync(file, JSON.stringify(cfg, null, 2));
    }
    return { status: 'ok', output: '1.5.24' };
  };
}

function makeCtx(over = {}) {
  const { agy = 'ok', ...rest } = over;
  return {
    mcpUrl: MCP,
    port: 4321,
    hookScript: HOOK,
    nodeBin: NODE,
    home,
    noHooks: false,
    run: fakeAgy(agy),
    log: (line) => logs.push(line),
    ...rest,
  };
}

describe('Antigravity adapter', () => {
  test('not installed: silent, no writes', async () => {
    await adapter.wire(makeCtx({ agy: 'missing' }));
    assert.deepEqual(logs, []);
    assert.equal(existsSync(join(home, '.gemini')), false);
  });

  test('agy present but broken and no config dirs: one manual line', async () => {
    await adapter.wire(makeCtx({ agy: 'failed' }));
    assert.equal(logs.length, 1);
    assert.match(logs[0], /agy mcp add --type http t3-board http:\/\/127\.0\.0\.1:4321\/mcp/);
  });

  test('fresh install: registers via agy CLI, installs hooks, prints wake line', async () => {
    await adapter.wire(makeCtx());
    assert.deepEqual(calls[1], ['agy', 'mcp', 'add', '--type', 'http', 't3-board', MCP]);
    assert.deepEqual(read(MCP_FILE()), { mcpServers: { 't3-board': { disabled: false, serverUrl: MCP } } });
    const hooks = read(HOOKS_FILE())['t3-board'];
    assert.equal(hooks.enabled, true);
    assert.equal(hooks.PreInvocation[0].type, 'command');
    assert.equal(hooks.PreInvocation[0].command, `${NODE} ${WRAPPER} --event pre-invocation`);
    assert.equal(hooks.Stop[0].command, `${NODE} ${WRAPPER} --event stop`);
    assert.equal(hooks.PostToolUse, undefined);
    assert.ok(logs.some((l) => l.startsWith('  ✓') && l.includes('Registered MCP')));
    assert.ok(logs.some((l) => l.startsWith('  ✓') && l.includes('hooks')));
    const wake = logs.find((l) => l.includes('BOARD_WAKE_CMD='));
    assert.ok(wake.includes(`BOARD_WAKE_CMD=cd /path/to/repo && agy --continue --settings '{"permissions":{"allow":["mcp(t3-board/*)"]}}' -p "$BOARD_PROMPT"`), wake);
    // agy rejects `-p --continue "<prompt>"` (exit 2: -p swallows --continue as its prompt), so -p must be last.
    assert.match(wake, /-p "\$BOARD_PROMPT"/);
    assert.doesNotMatch(wake, /-p --/);
    assert.deepEqual(backups(), []);
  });

  test('non-default port is forwarded to the hook command', async () => {
    await adapter.wire(makeCtx({ port: 5555, mcpUrl: 'http://127.0.0.1:5555/mcp' }));
    assert.ok(read(HOOKS_FILE())['t3-board'].Stop[0].command.endsWith('--event stop --port 5555'));
  });

  test('merge preserves other servers, hooks and unknown keys; backs up once', async () => {
    seed(MCP_FILE(), JSON.stringify({ mcpServers: { other: { serverUrl: 'http://x/mcp', headers: { A: 'b' } } }, extra: 1 }), 0o640);
    seed(HOOKS_FILE(), JSON.stringify({ mine: { Stop: [{ type: 'command', command: 'echo hi' }] } }));
    await adapter.wire(makeCtx());
    const mcp = read(MCP_FILE());
    assert.deepEqual(mcp.mcpServers.other, { serverUrl: 'http://x/mcp', headers: { A: 'b' } });
    assert.equal(mcp.extra, 1);
    assert.equal(mcp.mcpServers['t3-board'].serverUrl, MCP);
    const hooks = read(HOOKS_FILE());
    assert.deepEqual(hooks.mine, { Stop: [{ type: 'command', command: 'echo hi' }] });
    assert.ok(hooks['t3-board']);
    assert.equal(backups().filter((f) => f.startsWith('mcp_config')).length, 1);
    assert.equal(backups().filter((f) => f.startsWith('hooks')).length, 1);
    assert.equal(statSync(MCP_FILE()).mode & 0o777, 0o640);
  });

  test('idempotent re-run changes nothing and adds no backups', async () => {
    await adapter.wire(makeCtx());
    const mcpBefore = readFileSync(MCP_FILE(), 'utf8');
    const hooksBefore = readFileSync(HOOKS_FILE(), 'utf8');
    calls.length = 0;
    logs.length = 0;
    await adapter.wire(makeCtx());
    assert.equal(readFileSync(MCP_FILE(), 'utf8'), mcpBefore);
    assert.equal(readFileSync(HOOKS_FILE(), 'utf8'), hooksBefore);
    assert.deepEqual(backups(), []);
    assert.equal(calls.some((c) => c[1] === 'mcp'), false, 'no agy mcp add when already registered');
    assert.ok(logs.some((l) => l.includes('already registered')));
    assert.ok(logs.some((l) => l.includes('hooks already installed')));
  });

  test('changed port or checkout path updates our entries in place', async () => {
    await adapter.wire(makeCtx());
    await adapter.wire(makeCtx({ port: 5555, mcpUrl: 'http://127.0.0.1:5555/mcp' }));
    assert.equal(read(MCP_FILE()).mcpServers['t3-board'].serverUrl, 'http://127.0.0.1:5555/mcp');
    assert.equal(Object.keys(read(HOOKS_FILE())).length, 1);
    assert.equal(read(HOOKS_FILE())['t3-board'].PreInvocation.length, 1);
  });

  test('user-disabled hook stays disabled', async () => {
    seed(HOOKS_FILE(), JSON.stringify({ 't3-board': { enabled: false } }));
    await adapter.wire(makeCtx());
    assert.equal(read(HOOKS_FILE())['t3-board'].enabled, false);
    assert.ok(read(HOOKS_FILE())['t3-board'].Stop);
  });

  test('unparseable configs are left untouched and a snippet is printed', async () => {
    seed(MCP_FILE(), '{ not json');
    seed(HOOKS_FILE(), '// nope');
    await adapter.wire(makeCtx());
    assert.equal(readFileSync(MCP_FILE(), 'utf8'), '{ not json');
    assert.equal(readFileSync(HOOKS_FILE(), 'utf8'), '// nope');
    assert.deepEqual(backups(), []);
    assert.equal(calls.some((c) => c[1] === 'mcp'), false);
    assert.ok(logs.some((l) => l.startsWith('  !') && l.includes('mcp_config.json')));
    assert.ok(logs.some((l) => l.includes('"serverUrl"')));
    assert.ok(logs.some((l) => l.includes('PreInvocation')));
  });

  test('noHooks: MCP only', async () => {
    await adapter.wire(makeCtx({ noHooks: true }));
    assert.ok(read(MCP_FILE()).mcpServers['t3-board']);
    assert.equal(existsSync(HOOKS_FILE()), false);
  });

  test('agy add failing falls back to merging the JSON config', async () => {
    seed(MCP_FILE(), JSON.stringify({ mcpServers: { other: { serverUrl: 'http://x' } } }));
    await adapter.wire(makeCtx({ agy: 'add-fails' }));
    const mcp = read(MCP_FILE());
    assert.equal(mcp.mcpServers['t3-board'].serverUrl, MCP);
    assert.ok(mcp.mcpServers.other);
    assert.equal(backups().length >= 1, true);
  });

  test('IDE only (no agy binary, config dir present): JSON merge, hooks, no wake line', async () => {
    mkdirSync(join(home, '.gemini', 'antigravity'), { recursive: true });
    await adapter.wire(makeCtx({ agy: 'missing' }));
    assert.deepEqual(read(MCP_FILE()), { mcpServers: { 't3-board': { serverUrl: MCP, disabled: false } } });
    assert.ok(read(HOOKS_FILE())['t3-board']);
    assert.equal(logs.some((l) => l.includes('BOARD_WAKE_CMD')), false);
  });

  test('empty (0-byte) config file is treated as empty object', async () => {
    seed(MCP_FILE(), '');
    await adapter.wire(makeCtx());
    assert.equal(read(MCP_FILE()).mcpServers['t3-board'].serverUrl, MCP);
  });

  test('missing hook wrapper: hooks skipped with a warning, MCP still registered', async () => {
    await adapter.wire(makeCtx({ hookScript: '/nonexistent/packages/client/dist/cli/hook.js' }));
    assert.ok(read(MCP_FILE()).mcpServers['t3-board']);
    assert.equal(existsSync(HOOKS_FILE()), false);
    assert.ok(logs.some((l) => l.startsWith('  !') && l.includes('hook script not found')));
  });

  test('never throws on an unwritable home', async () => {
    await adapter.wire(makeCtx({ home: '/dev/null/nope', agy: 'add-fails' }));
    assert.ok(logs.length > 0);
  });
});

function runWrapper(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WRAPPER, ...args], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env } });
    let stdout = '';
    child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout }));
    child.stdin.end(JSON.stringify({ hookEventName: 'PreInvocation', conversationId: 'c1' }));
  });
}

describe('Antigravity hook wrapper', () => {
  let server;
  let port;
  let pending;
  beforeEach(async () => {
    pending = { count: 1, formatted: 'Board message from alice: pushed abc123' };
    server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(pending));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    port = server.address().port;
  });
  afterEach(() => server.close());

  test('pre-invocation injects a systemMessage step', async () => {
    const out = await runWrapper(['--event', 'pre-invocation', '--port', String(port)]);
    assert.equal(out.code, 0);
    assert.deepEqual(JSON.parse(out.stdout), {
      injectSteps: [{ systemMessage: { systemMessage: 'Board message from alice: pushed abc123' } }],
    });
  });

  test('stop returns decision continue with the messages as reason', async () => {
    const out = await runWrapper(['--event', 'stop', '--port', String(port)]);
    assert.deepEqual(JSON.parse(out.stdout), { decision: 'continue', reason: 'Board message from alice: pushed abc123' });
  });

  test('empty inbox: allow / no steps', async () => {
    pending = { count: 0, formatted: '' };
    assert.deepEqual(JSON.parse((await runWrapper(['--event', 'stop', '--port', String(port)])).stdout), { decision: 'allow' });
    assert.deepEqual(JSON.parse((await runWrapper(['--event', 'pre-invocation', '--port', String(port)])).stdout), { injectSteps: [] });
  });

  test('daemon down: fail-open, exit 0, valid JSON', async () => {
    server.close();
    const out = await runWrapper(['--event', 'stop', '--port', '1']);
    assert.equal(out.code, 0);
    assert.deepEqual(JSON.parse(out.stdout), { decision: 'allow' });
  });

  test('unknown event: exit 0, no output', async () => {
    const out = await runWrapper(['--event', 'bogus']);
    assert.equal(out.code, 0);
    assert.equal(out.stdout, '');
  });
});

// Read-only check against the real `agy` binary in a throwaway HOME (skipped when agy is absent).
const AGY = process.env.AGY_BIN || join(homedir(), '.local', 'bin', 'agy');
describe('real agy (temp HOME)', { skip: !existsSync(AGY) }, () => {
  const realRun = (command, args, timeoutMs) =>
    new Promise((resolve) => {
      execFile(AGY, args, { timeout: timeoutMs, env: { ...process.env, HOME: home } }, (error, stdout, stderr) => {
        if (error && error.code === 'ENOENT') return resolve({ status: 'missing', output: '' });
        resolve({ status: error ? 'failed' : 'ok', output: `${stdout}${stderr}` });
      });
    });

  test('adapter registers through the real CLI; agy mcp list sees it; re-run is a no-op', async () => {
    const ctx = makeCtx({ run: realRun });
    await adapter.wire(ctx);
    assert.deepEqual(read(MCP_FILE()), { mcpServers: { 't3-board': { disabled: false, serverUrl: MCP } } });
    const listed = await realRun('agy', ['mcp', 'list'], 10_000);
    assert.match(listed.output, /t3-board\s+http\s+enabled\s+http:\/\/127\.0\.0\.1:4321\/mcp/);
    logs.length = 0;
    await adapter.wire(ctx);
    assert.ok(logs.some((l) => l.includes('already registered')));
    assert.deepEqual(backups(), []);
  });
});
