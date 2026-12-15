import { afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { adapter as claude } from '../dist/cli/harness/claude.js';
import { adapter as codex } from '../dist/cli/harness/codex.js';

const NODE = '/usr/local/bin/node';
const HOOK = '/opt/coordinate/packages/client/dist/cli/hook.js';
const MCP = 'http://127.0.0.1:4321/mcp';

let home;
let calls;
let logs;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'harness-test-'));
  calls = [];
  logs = [];
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function makeCtx(over = {}) {
  const { tool = 'ok', output = '', ...rest } = over;
  return {
    mcpUrl: MCP,
    port: 4321,
    hookScript: HOOK,
    nodeBin: NODE,
    home,
    noHooks: false,
    async run(command, args) {
      calls.push([command, ...args]);
      if (tool === 'missing') return { status: 'missing', output: '' };
      if (tool === 'failed') return { status: 'failed', output: '' };
      if (tool === 'add-fails' && args[0] === 'mcp') return { status: 'failed', output: 'boom' };
      if (tool === 'already' && args[0] === 'mcp') return { status: 'failed', output: 'MCP server t3-board already exists' };
      return { status: 'ok', output };
    },
    log: (line) => logs.push(line),
    ...rest,
  };
}

const read = (...p) => JSON.parse(readFileSync(join(home, ...p), 'utf8'));
const backups = (dir) => readdirSync(join(home, dir)).filter((f) => f.includes('.bak-'));
const cmd = (mode) => `${NODE} ${HOOK} --mode ${mode}`;

const SUITES = [
  {
    name: 'Claude Code',
    adapter: claude,
    dir: '.claude',
    file: 'settings.json',
    bin: 'claude',
    modes: ['claude-post-tool', 'claude-stop'],
    mcpArgs: ['claude', 'mcp', 'add', '--transport', 'http', '--scope', 'user', 't3-board', MCP],
    matcher: true,
  },
  {
    name: 'Codex',
    adapter: codex,
    dir: '.codex',
    file: 'hooks.json',
    bin: 'codex',
    modes: ['codex-post-tool', 'codex-stop'],
    mcpArgs: ['codex', 'mcp', 'add', 't3-board', '--url', MCP],
    matcher: false,
  },
];

for (const s of SUITES) {
  describe(`${s.name} adapter`, () => {
    const filePath = () => join(home, s.dir, s.file);
    const seed = (text, mode) => {
      mkdirSync(join(home, s.dir), { recursive: true });
      writeFileSync(filePath(), text, { mode });
      if (mode) chmodSync(filePath(), mode);
    };

    test('fresh install registers MCP and writes hooks', async () => {
      await s.adapter.wire(makeCtx());
      assert.deepEqual(calls[1], s.mcpArgs);
      assert.ok(logs.some((l) => l.includes(`Registered MCP server "t3-board" in ${s.name}`)));
      const cfg = read(s.dir, s.file);
      const [postMode, stopMode] = s.modes;
      const post = { hooks: [{ type: 'command', command: cmd(postMode) }] };
      if (s.matcher) post.matcher = '';
      assert.deepEqual(cfg.hooks.PostToolUse, [post]);
      assert.deepEqual(cfg.hooks.Stop, [{ hooks: [{ type: 'command', command: cmd(stopMode) }] }]);
      assert.equal(statSync(filePath()).mode & 0o777, 0o600);
      assert.equal(readdirSync(join(home, s.dir)).filter((f) => f.includes('.bak-')).length, 0);
      assert.equal(logs.some((l) => l.includes('/hooks')), s.name === 'Codex');
    });

    test('quotes paths with spaces and quotes', async () => {
      await s.adapter.wire(makeCtx({ hookScript: "/opt/my dir/it's/cli/hook.js", nodeBin: '/n o/node' }));
      const command = read(s.dir, s.file).hooks.Stop[0].hooks[0].command;
      assert.equal(command, `'/n o/node' '/opt/my dir/it'\\''s/cli/hook.js' --mode ${s.modes[1]}`);
    });

    test('a non-default port is baked into the hook command and updated in place', async () => {
      await s.adapter.wire(makeCtx({ port: 4777, mcpUrl: 'http://127.0.0.1:4777/mcp' }));
      for (const [event, mode] of [['PostToolUse', s.modes[0]], ['Stop', s.modes[1]]]) {
        assert.equal(read(s.dir, s.file).hooks[event][0].hooks[0].command, `${cmd(mode)} --port 4777`);
      }
      await s.adapter.wire(makeCtx());
      const cfg = read(s.dir, s.file);
      assert.equal(cfg.hooks.Stop.length, 1);
      assert.deepEqual(cfg.hooks.Stop[0].hooks, [{ type: 'command', command: cmd(s.modes[1]) }]);
      assert.equal(cfg.hooks.PostToolUse[0].hooks.length, 1);
    });

    test('merges without clobbering other settings or hooks; backs up with mode preserved', async () => {
      const original = {
        theme: 'dark',
        hooks: {
          PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo other' }] }],
          PreToolUse: [{ hooks: [{ type: 'command', command: 'echo pre' }] }],
        },
      };
      seed(JSON.stringify(original, null, 2), 0o640);
      await s.adapter.wire(makeCtx());
      const cfg = read(s.dir, s.file);
      assert.equal(cfg.theme, 'dark');
      assert.deepEqual(cfg.hooks.PreToolUse, original.hooks.PreToolUse);
      assert.deepEqual(cfg.hooks.PostToolUse[0], original.hooks.PostToolUse[0]);
      assert.equal(cfg.hooks.PostToolUse.length, 2);
      assert.equal(cfg.hooks.PostToolUse[1].hooks[0].command, cmd(s.modes[0]));
      assert.equal(cfg.hooks.Stop.length, 1);
      const [bak] = backups(s.dir);
      assert.ok(bak, 'backup exists');
      assert.match(bak, new RegExp(`^${s.file.replace('.', '\\.')}\\.bak-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d{3}Z$`));
      assert.deepEqual(JSON.parse(readFileSync(join(home, s.dir, bak), 'utf8')), original);
      assert.equal(statSync(join(home, s.dir, bak)).mode & 0o777, 0o640);
      assert.equal(statSync(filePath()).mode & 0o777, 0o640);
    });

    test('idempotent re-run: no duplicate, no new backup', async () => {
      seed(JSON.stringify({ theme: 'dark' }), 0o600);
      await s.adapter.wire(makeCtx());
      const first = readFileSync(filePath(), 'utf8');
      const nBackups = backups(s.dir).length;
      logs.length = 0;
      await s.adapter.wire(makeCtx());
      assert.equal(readFileSync(filePath(), 'utf8'), first);
      assert.equal(backups(s.dir).length, nBackups);
      assert.ok(logs.some((l) => l.includes('already installed')));
      assert.equal(logs.some((l) => l.includes('/hooks')), false);
      const cfg = read(s.dir, s.file);
      assert.equal(cfg.hooks.PostToolUse.length, 1);
      assert.equal(cfg.hooks.Stop.length, 1);
    });

    test('checkout path change updates in place instead of duplicating', async () => {
      await s.adapter.wire(makeCtx());
      const moved = '/home/u/new place/packages/client/dist/cli/hook.js';
      await s.adapter.wire(makeCtx({ hookScript: moved }));
      const cfg = read(s.dir, s.file);
      assert.equal(cfg.hooks.PostToolUse.length, 1);
      assert.equal(cfg.hooks.PostToolUse[0].hooks.length, 1);
      assert.equal(cfg.hooks.Stop.length, 1);
      assert.equal(cfg.hooks.Stop[0].hooks[0].command, `${NODE} '${moved}' --mode ${s.modes[1]}`);
      assert.equal(backups(s.dir).length, 1);
    });

    test('unparseable file is left untouched and manual snippet printed', async () => {
      const broken = '{ "theme": "dark", // oops\n';
      seed(broken, 0o600);
      await s.adapter.wire(makeCtx());
      assert.equal(readFileSync(filePath(), 'utf8'), broken);
      assert.equal(backups(s.dir).length, 0);
      assert.ok(logs.some((l) => l.includes('left untouched')));
      assert.ok(logs.some((l) => l.includes(cmd(s.modes[1]))));
      assert.ok(logs.some((l) => l.includes('Registered MCP server')));
    });

    test('non-object hooks value is left untouched', async () => {
      seed('{"hooks":[]}', 0o600);
      await s.adapter.wire(makeCtx());
      assert.equal(readFileSync(filePath(), 'utf8'), '{"hooks":[]}');
      assert.ok(logs.some((l) => l.includes('left untouched')));
    });

    test('noHooks registers MCP only', async () => {
      await s.adapter.wire(makeCtx({ noHooks: true }));
      assert.deepEqual(calls[1], s.mcpArgs);
      assert.equal(existsSync(join(home, s.dir)), false);
    });

    test('tool missing is a silent no-op', async () => {
      await s.adapter.wire(makeCtx({ tool: 'missing' }));
      assert.deepEqual(calls, [[s.bin, '--version']]);
      assert.deepEqual(logs, []);
      assert.equal(existsSync(join(home, s.dir)), false);
    });

    test('tool failing --version warns and writes nothing', async () => {
      await s.adapter.wire(makeCtx({ tool: 'failed' }));
      assert.equal(logs.length, 1);
      assert.match(logs[0], /^  ! /);
      assert.equal(existsSync(join(home, s.dir)), false);
    });

    test('MCP add failure warns but hooks still install', async () => {
      await s.adapter.wire(makeCtx({ tool: 'add-fails' }));
      assert.ok(logs.some((l) => l.startsWith('  ! Could not register')));
      assert.ok(existsSync(filePath()));
    });

    test('already-registered MCP counts as success', async () => {
      await s.adapter.wire(makeCtx({ tool: 'already' }));
      assert.ok(logs.some((l) => l.includes('Registered MCP server')));
      assert.ok(existsSync(filePath()));
    });

    test('empty file is treated as {} without a backup', async () => {
      seed('', 0o600);
      await s.adapter.wire(makeCtx());
      assert.equal(read(s.dir, s.file).hooks.Stop.length, 1);
      assert.equal(backups(s.dir).length, 0);
    });

    test('never throws when the config path is unwritable', async () => {
      mkdirSync(join(home, s.dir, s.file), { recursive: true }); // a directory where the file should be
      await s.adapter.wire(makeCtx());
      assert.ok(logs.some((l) => l.startsWith('  ! Could not install')));
    });

    test('no secrets or token-like values in logs', async () => {
      await s.adapter.wire(makeCtx());
      assert.equal(logs.some((l) => /secret|token|bearer/i.test(l)), false);
    });
  });
}

describe('Codex specifics', () => {
  test('inline hook.js in config.toml skips hooks.json', async () => {
    mkdirSync(join(home, '.codex'));
    writeFileSync(join(home, '.codex', 'config.toml'), `[[hooks.Stop]]\ncommand = "node ${HOOK} --mode codex-stop"\n`);
    await codex.wire(makeCtx());
    assert.equal(existsSync(join(home, '.codex', 'hooks.json')), false);
    assert.ok(logs.some((l) => l.includes('config.toml')));
  });

  test('never edits config.toml', async () => {
    mkdirSync(join(home, '.codex'));
    const toml = '[hooks.state]\n';
    writeFileSync(join(home, '.codex', 'config.toml'), toml);
    await codex.wire(makeCtx());
    assert.equal(readFileSync(join(home, '.codex', 'config.toml'), 'utf8'), toml);
  });

  test('trust line printed when hooks written', async () => {
    await codex.wire(makeCtx());
    assert.ok(logs.some((l) => l.includes('/hooks') && l.includes('trust')));
  });
});

describe('Claude specifics', () => {
  test('foreign hook with different mode is untouched', async () => {
    const other = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node /x/cli/hook.js --mode codex-stop' }] }] } };
    mkdirSync(join(home, '.claude'));
    writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify(other));
    await claude.wire(makeCtx());
    const cfg = read('.claude', 'settings.json');
    assert.equal(cfg.hooks.Stop.length, 2);
    assert.equal(cfg.hooks.Stop[0].hooks[0].command, other.hooks.Stop[0].hooks[0].command);
  });

  test('writes through a symlinked settings.json', async () => {
    const { symlinkSync } = await import('node:fs');
    mkdirSync(join(home, '.claude'));
    mkdirSync(join(home, 'dotfiles'));
    writeFileSync(join(home, 'dotfiles', 'settings.json'), '{"a":1}');
    symlinkSync(join(home, 'dotfiles', 'settings.json'), join(home, '.claude', 'settings.json'));
    await claude.wire(makeCtx());
    assert.equal(JSON.parse(readFileSync(join(home, 'dotfiles', 'settings.json'), 'utf8')).a, 1);
    assert.ok(JSON.parse(readFileSync(join(home, 'dotfiles', 'settings.json'), 'utf8')).hooks.Stop);
    assert.ok(statSync(join(home, '.claude', 'settings.json')).isFile());
  });
});
