import { afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { adapter } from '../dist/cli/harness/t3code.js';

const MCP = 'http://127.0.0.1:4321/mcp';

let home;
let logs;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 't3code-test-'));
  logs = [];
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function makeCtx(over = {}) {
  return {
    mcpUrl: MCP,
    port: 4321,
    hookScript: '/opt/coordinate/packages/client/dist/cli/hook.js',
    nodeBin: '/usr/local/bin/node',
    home,
    noHooks: false,
    async run() {
      throw new Error('t3code adapter must not shell out');
    },
    log: (line) => logs.push(line),
    ...over,
  };
}

const settingsPath = () => join(home, '.t3', 'userdata', 'settings.json');
const backups = () =>
  existsSync(join(home, '.t3', 'userdata'))
    ? readdirSync(join(home, '.t3', 'userdata')).filter((f) => f.includes('.bak-'))
    : [];

function seed(text, mode = 0o644) {
  mkdirSync(join(home, '.t3', 'userdata'), { recursive: true });
  writeFileSync(settingsPath(), text, { mode });
}

describe('T3 Code adapter', () => {
  test('silent no-op when T3 Code is not installed', async () => {
    await adapter.wire(makeCtx());
    assert.deepEqual(logs, []);
    assert.equal(existsSync(join(home, '.t3')), false);
  });

  test('fresh settings.json gets the mcpServers entry', async () => {
    seed('{}');
    await adapter.wire(makeCtx());
    const cfg = JSON.parse(readFileSync(settingsPath(), 'utf8'));
    assert.deepEqual(cfg.mcpServers['t3-board'], {
      enabled: true,
      transport: { type: 'http', url: MCP, headers: [] },
    });
    assert.ok(logs.some((l) => l.includes('Registered MCP server "t3-board" in T3 Code')));
  });

  test('merges: preserves other settings/servers, backs up with mode, updates url in place', async () => {
    const original = {
      theme: 'dark',
      mcpServers: {
        other: { enabled: true, transport: { type: 'http', url: 'http://x/mcp', headers: [] } },
        't3-board': { enabled: true, transport: { type: 'http', url: 'http://127.0.0.1:9999/mcp', headers: [{ name: 'x', value: 'y' }] } },
      },
    };
    seed(JSON.stringify(original, null, 2), 0o640);
    await adapter.wire(makeCtx());
    const cfg = JSON.parse(readFileSync(settingsPath(), 'utf8'));
    assert.equal(cfg.theme, 'dark');
    assert.deepEqual(cfg.mcpServers.other, original.mcpServers.other);
    assert.equal(cfg.mcpServers['t3-board'].transport.url, MCP);
    assert.deepEqual(cfg.mcpServers['t3-board'].transport.headers, [{ name: 'x', value: 'y' }]);
    const [bak] = backups();
    assert.ok(bak, 'backup exists');
    assert.deepEqual(JSON.parse(readFileSync(join(home, '.t3', 'userdata', bak), 'utf8')), original);
    assert.equal(statSync(join(home, '.t3', 'userdata', bak)).mode & 0o777, 0o640);
    assert.equal(statSync(settingsPath()).mode & 0o777, 0o640);
  });

  test('idempotent re-run: no change, no new backup', async () => {
    seed('{}');
    await adapter.wire(makeCtx());
    const first = readFileSync(settingsPath(), 'utf8');
    const n = backups().length;
    logs.length = 0;
    await adapter.wire(makeCtx());
    assert.equal(readFileSync(settingsPath(), 'utf8'), first);
    assert.equal(backups().length, n);
    assert.ok(logs.some((l) => l.includes('already registered')));
  });

  test('unparseable settings left untouched with manual snippet', async () => {
    seed('{broken');
    await adapter.wire(makeCtx());
    assert.equal(readFileSync(settingsPath(), 'utf8'), '{broken');
    assert.equal(backups().length, 0);
    assert.ok(logs.some((l) => l.includes('left untouched')));
    assert.ok(logs.some((l) => l.includes(MCP)));
  });

  test('missing settings.json inside an installed userdata dir is created', async () => {
    mkdirSync(join(home, '.t3', 'userdata'), { recursive: true });
    await adapter.wire(makeCtx());
    const cfg = JSON.parse(readFileSync(settingsPath(), 'utf8'));
    assert.equal(cfg.mcpServers['t3-board'].transport.url, MCP);
  });
});
