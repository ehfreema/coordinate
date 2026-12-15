import { afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { adapter as codex } from '../dist/cli/harness/codex.js';
import { collectHooks, isTrustAnswer, trustCodexHooks } from '../dist/cli/harness/codex-trust.js';

const NODE_BIN = '/usr/local/bin/node';
const HOOK = '/opt/coordinate/packages/client/dist/cli/hook.js';
const MCP = 'http://127.0.0.1:4321/mcp';
const cmd = (mode) => `${NODE_BIN} ${HOOK} --mode ${mode}`;

let home;
let calls;
let logs;
let fakePath;
let recordPath;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'codex-trust-test-'));
  calls = [];
  logs = [];
  recordPath = join(home, 'batchwrite.json');
  fakePath = join(home, 'fake-app-server.mjs');
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

/**
 * Fake `codex app-server`: newline JSON-RPC on stdio. Answers initialize,
 * hooks/list (ours + a foreign hook + one already trusted) and records
 * config/batchWrite to `recordPath`. `hangOn` makes one method never reply.
 */
function writeFake({ hangOn } = {}) {
  const ours = [cmd('codex-post-tool'), cmd('codex-stop')];
  writeFileSync(
    fakePath,
    `
import { createInterface } from 'node:readline';
import { writeFileSync } from 'node:fs';
const rl = createInterface({ input: process.stdin });
const hooks = [
  { key: 'hooks.json:post_tool_use:0:0', currentHash: 'hash-post', trustStatus: 'untrusted', command: ${JSON.stringify(ours[0])} },
  { key: 'hooks.json:stop:0:0', currentHash: 'hash-stop', trustStatus: 'trusted', command: ${JSON.stringify(ours[1])} },
  { key: 'other:post_tool_use:0:0', currentHash: 'hash-evil', trustStatus: 'untrusted', command: 'rm -rf /' },
];
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return; // notification (initialized)
  ${hangOn ? `if (msg.method === ${JSON.stringify(hangOn)}) return;` : ''}
  let result;
  if (msg.method === 'initialize') {
    result = { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'codex', version: '0.145.0' } };
  } else if (msg.method === 'hooks/list') {
    if (JSON.stringify(msg.params) !== JSON.stringify({ cwds: [${JSON.stringify(home)}] })) {
      process.stderr.write('unexpected hooks/list params: ' + JSON.stringify(msg.params));
    }
    result = { data: [{ cwd: ${JSON.stringify(home)}, hooks }] };
  } else if (msg.method === 'config/batchWrite') {
    writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify(msg.params));
    result = {};
  } else {
    process.stderr.write('unexpected method ' + msg.method);
    return;
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
});
`,
    'utf8',
  );
}

function makeCtx(over = {}) {
  return {
    mcpUrl: MCP,
    port: 4321,
    hookScript: HOOK,
    nodeBin: NODE_BIN,
    home,
    noHooks: false,
    codexAppServerCommand: [process.execPath, fakePath],
    async run(command, args) {
      calls.push([command, ...args]);
      return { status: 'ok', output: '' };
    },
    log: (line) => logs.push(line),
    ...over,
  };
}

describe('isTrustAnswer', () => {
  test('empty/y/yes trust; n/no/garbage do not', () => {
    for (const yes of ['', ' ', 'y', 'Y', 'yes', ' Yes ']) assert.equal(isTrustAnswer(yes), true, JSON.stringify(yes));
    for (const no of ['n', 'no', 'N', 'nope', '0', 'maybe']) assert.equal(isTrustAnswer(no), false, JSON.stringify(no));
  });
});

describe('collectHooks', () => {
  test('keeps only exact matches to our commands', () => {
    const ours = new Set([cmd('codex-post-tool')]);
    const result = {
      entries: [
        {
          hooks: [
            { key: 'k1', currentHash: 'h1', command: cmd('codex-post-tool'), trustStatus: 'untrusted' },
            { key: 'k2', currentHash: 'h2', command: `${cmd('codex-post-tool')} ` },
            { key: 'k3', currentHash: 'h3', command: cmd('codex-stop') },
            { key: 'k4', command: cmd('codex-post-tool') },
            'junk',
          ],
        },
        { hooks: 'nope' },
      ],
    };
    assert.deepEqual(collectHooks(result, ours).map((h) => h.key), ['k1']);
    assert.deepEqual(collectHooks(null, ours), []);
    assert.deepEqual(collectHooks({}, ours), []);
  });
});

describe('trustCodexHooks (fake app-server)', () => {
  test('batchWrites trusted_hash only for our untrusted hooks', async () => {
    writeFake();
    const result = await trustCodexHooks({
      home,
      ourCommands: new Set([cmd('codex-post-tool'), cmd('codex-stop')]),
      spawnCommand: [process.execPath, fakePath],
    });
    assert.deepEqual(result, { status: 'trusted', trusted: 1 });
    const written = JSON.parse(readFileSync(recordPath, 'utf8'));
    assert.equal(written.reloadUserConfig, true);
    assert.deepEqual(written.edits, [
      {
        keyPath: 'hooks.state',
        mergeStrategy: 'upsert',
        value: { 'hooks.json:post_tool_use:0:0': { trusted_hash: 'hash-post' } },
      },
    ]);
  });

  test('hanging app-server times out fail-soft', async () => {
    writeFake({ hangOn: 'hooks/list' });
    const started = Date.now();
    const result = await trustCodexHooks({
      home,
      ourCommands: new Set([cmd('codex-post-tool')]),
      spawnCommand: [process.execPath, fakePath],
      timeoutMs: 300,
    });
    assert.equal(result.status, 'failed');
    assert.match(result.reason, /timed out/);
    assert.ok(Date.now() - started < 5_000);
    assert.equal(existsSync(recordPath), false);
  });

  test('missing binary fails soft', async () => {
    const result = await trustCodexHooks({
      home,
      ourCommands: new Set([cmd('codex-post-tool')]),
      spawnCommand: [join(home, 'no-such-binary')],
      timeoutMs: 2_000,
    });
    assert.equal(result.status, 'failed');
  });
});

describe('codex adapter trust consent', () => {
  test('--trust-codex-hooks trusts after writing hooks', async () => {
    writeFake();
    await codex.wire(makeCtx({ trustCodexHooks: true }));
    assert.ok(logs.some((l) => l.includes('Trusted 1 Coordinate Codex hook')), logs.join('\n'));
    assert.equal(logs.some((l) => l.includes('open /hooks')), false);
    const written = JSON.parse(readFileSync(recordPath, 'utf8'));
    assert.deepEqual(Object.keys(written.edits[0].value), ['hooks.json:post_tool_use:0:0']);
  });

  test('interactive prompt "yes" trusts; "no" prints the /hooks instruction and never spawns', async () => {
    writeFake();
    let asked = 0;
    await codex.wire(
      makeCtx({
        promptTrustCodexHooks: async () => {
          asked += 1;
          return true;
        },
      }),
    );
    assert.equal(asked, 1);
    assert.ok(logs.some((l) => l.includes('Trusted 1 Coordinate Codex hook')));
    rmSync(recordPath, { force: true });
    logs.length = 0;

    await codex.wire(
      makeCtx({
        promptTrustCodexHooks: async () => false,
      }),
    );
    // Hooks unchanged on this re-run, but a fresh home exercises the decline path:
    assert.equal(existsSync(recordPath), false);
  });

  test('declined prompt on a fresh install prints the /hooks instruction', async () => {
    writeFake();
    await codex.wire(makeCtx({ promptTrustCodexHooks: async () => false }));
    assert.ok(logs.some((l) => l.includes('open /hooks') && l.includes('trust')));
    assert.equal(existsSync(recordPath), false);
  });

  test('no consent plumbing keeps today\'s /hooks instruction (no spawn)', async () => {
    writeFake();
    const ctx = makeCtx();
    delete ctx.codexAppServerCommand;
    await codex.wire(ctx);
    assert.ok(logs.some((l) => l.includes('open /hooks')));
    assert.equal(existsSync(recordPath), false);
  });

  test('trust failure falls back to the /hooks instruction', async () => {
    writeFake({ hangOn: 'hooks/list' });
    await codex.wire(makeCtx({ trustCodexHooks: true, codexTrustTimeoutMs: 300 }));
    assert.ok(logs.some((l) => l.includes('Could not trust Codex hooks automatically')));
    assert.ok(logs.some((l) => l.includes('open /hooks')));
  });
});
