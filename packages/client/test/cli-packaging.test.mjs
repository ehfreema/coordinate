import { afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  buildLaunchdPlist,
  buildSystemdUnit,
  ensureStableRuntime,
  launchAgentPlistPath,
  mayTakeOverLaunchdJob,
  runtimeBaseDir,
  systemdUnitPath,
  uninstallService,
} from '../dist/cli/service.js';

const MAIN = new URL('../dist/cli/main.js', import.meta.url).pathname;
const PKG_JSON = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const RUNTIME = join(tmpdir(), 'coordinate-runtime-root');
const ENTRY = `${RUNTIME}/dist/index.js`;
const ENV_FILE = '/home/u/.config/t3-board/client.env';

let tmp;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'coordinate-cli-test-'));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function fakePackage(root, version = '1.2.3') {
  mkdirSync(join(root, 'dist', 'cli'), { recursive: true });
  mkdirSync(join(root, 'node_modules', 'some-dep'), { recursive: true });
  mkdirSync(join(root, 'ui'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'coordinate-agent', version }));
  writeFileSync(join(root, 'dist', 'index.js'), '// daemon\n');
  writeFileSync(join(root, 'dist', 'cli', 'hook.js'), '// hook\n');
  writeFileSync(join(root, 'node_modules', 'some-dep', 'index.js'), '// dep\n');
  writeFileSync(join(root, 'ui', 'index.html'), '<html/>\n');
}

describe('package manifest (publishable coordinate-agent)', () => {
  test('name, bin, files and bundled shared', () => {
    assert.equal(PKG_JSON.name, 'coordinate-agent');
    assert.match(PKG_JSON.version, /^\d+\.\d+\.\d+$/, 'version must be plain semver');
    assert.equal(PKG_JSON.bin?.coordinate, 'dist/cli/main.js');
    assert.ok(PKG_JSON.files.includes('dist'));
    assert.ok(PKG_JSON.files.includes('ui'));
    assert.ok(PKG_JSON.files.includes('assets'));
    assert.deepEqual(PKG_JSON.bundleDependencies, ['@t3-board/shared']);
    assert.equal(PKG_JSON.private, undefined);
  });

  test('public dependencies have real version ranges', () => {
    for (const dep of ['@modelcontextprotocol/sdk', 'dotenv', 'ws', 'zod', '@t3-board/shared']) {
      assert.ok(PKG_JSON.dependencies[dep], `${dep} missing`);
      assert.notEqual(PKG_JSON.dependencies[dep], '*', `${dep} must be pinned for publishing`);
    }
  });
});

describe('systemd unit generation', () => {
  test('unit points at entry + env file with restart policy', () => {
    const unit = buildSystemdUnit({
      nodeBin: '/opt/homebrew/bin/node',
      clientEntry: ENTRY,
      workingDir: RUNTIME,
      envFile: ENV_FILE,
    });
    assert.match(unit, /\[Unit\]/);
    assert.match(unit, new RegExp(`^WorkingDirectory=${escapeRe(RUNTIME)}$`, 'm'));
    assert.match(unit, new RegExp(`^EnvironmentFile=${escapeRe(ENV_FILE)}$`, 'm'));
    assert.match(unit, new RegExp(`^ExecStart=/opt/homebrew/bin/node ${escapeRe(ENTRY)}$`, 'm'));
    assert.match(unit, /^Restart=on-failure$/m);
    assert.match(unit, /^RestartSec=5$/m);
    assert.match(unit, /^WantedBy=default\.target$/m);
    assert.ok(!unit.includes('_npx'), 'unit must never point into an npx cache');
  });

  test('paths with spaces are quoted in ExecStart', () => {
    const unit = buildSystemdUnit({
      nodeBin: '/opt/my node/node',
      clientEntry: '/home/a b/runtime/dist/index.js',
      workingDir: '/home/a b/runtime',
      envFile: ENV_FILE,
    });
    assert.match(unit, /^ExecStart="\/opt\/my node\/node" "\/home\/a b\/runtime\/dist\/index\.js"$/m);
  });
});

describe('launchd takeover', () => {
  test('updates the job it owns', () => {
    const path = launchAgentPlistPath('/home/u');
    assert.deepEqual(mayTakeOverLaunchdJob({ loadedPath: path, plistPath: path, running: true }), {
      takeOver: true,
    });
  });

  test('never stops a different install that is running', () => {
    const verdict = mayTakeOverLaunchdJob({
      loadedPath: '/tmp/other-install/Library/LaunchAgents/com.t3.bridge-client.plist',
      plistPath: launchAgentPlistPath('/home/u'),
      running: true,
    });
    assert.equal(verdict.takeOver, false);
    assert.match(verdict.reason, /already running from \/tmp\/other-install/);
  });

  test('takes over a loaded job that is not running', () => {
    assert.deepEqual(
      mayTakeOverLaunchdJob({
        loadedPath: '/tmp/stale/com.t3.bridge-client.plist',
        plistPath: launchAgentPlistPath('/home/u'),
        running: false,
      }),
      { takeOver: true },
    );
  });

  test('takes over when nothing is loaded', () => {
    assert.deepEqual(
      mayTakeOverLaunchdJob({ loadedPath: '', plistPath: launchAgentPlistPath('/home/u'), running: false }),
      { takeOver: true },
    );
  });
});

describe('launchd plist generation', () => {
  test('plist has label, entry, env file and logs', () => {
    const plist = buildLaunchdPlist({
      nodeBin: '/opt/homebrew/bin/node',
      clientEntry: ENTRY,
      workingDir: RUNTIME,
      envFile: ENV_FILE,
      home: '/home/u',
    });
    assert.match(plist, /<string>com\.t3\.bridge-client<\/string>/);
    assert.ok(plist.includes(`<string>${ENTRY}</string>`));
    assert.ok(plist.includes(`<string>${ENV_FILE}</string>`));
    assert.ok(plist.includes('<key>RunAtLoad</key>\n\t<true/>'));
    assert.ok(plist.includes('/home/u/Library/Logs/t3-board/bridge-client.stderr.log'));
  });

  test('plist XML-escapes special characters', () => {
    const plist = buildLaunchdPlist({
      nodeBin: '/opt/homebrew/bin/node',
      clientEntry: '/home/a&b/runtime/dist/index.js',
      workingDir: RUNTIME,
      envFile: ENV_FILE,
      home: '/home/u',
    });
    assert.ok(plist.includes('/home/a&amp;b/runtime/dist/index.js'));
    assert.ok(!plist.includes('/home/a&b/runtime'));
  });
});

describe('ensureStableRuntime', () => {
  test('copies an installed package (under node_modules) to the stable runtime dir', () => {
    const home = join(tmp, 'home');
    const pkgRoot = join(tmp, 'prefix', 'lib', 'node_modules', 'coordinate-agent');
    fakePackage(pkgRoot);
    const result = ensureStableRuntime({ pkgRoot, home });
    assert.equal(result.installed, true);
    assert.equal(result.copied, true);
    assert.equal(result.root, join(runtimeBaseDir(home), '1.2.3'));
    assert.equal(readFileSync(result.entry, 'utf8'), '// daemon\n');
    assert.equal(readFileSync(result.hookScript, 'utf8'), '// hook\n');
    assert.equal(readFileSync(join(result.root, 'node_modules', 'some-dep', 'index.js'), 'utf8'), '// dep\n');
    assert.equal(readFileSync(join(result.root, 'ui', 'index.html'), 'utf8'), '<html/>\n');
    assert.ok(existsSync(join(result.root, '.coordinate-runtime.json')));
  });

  test('reuses an existing stable copy instead of re-copying', () => {
    const home = join(tmp, 'home');
    const pkgRoot = join(tmp, 'lib', 'node_modules', 'coordinate-agent');
    fakePackage(pkgRoot);
    const first = ensureStableRuntime({ pkgRoot, home });
    writeFileSync(join(pkgRoot, 'dist', 'index.js'), '// changed\n');
    const second = ensureStableRuntime({ pkgRoot, home });
    assert.equal(second.copied, false);
    assert.equal(second.reused, true);
    assert.equal(second.root, first.root);
    assert.equal(readFileSync(second.entry, 'utf8'), '// daemon\n');
  });

  test('repo checkout layout is left in place (no copy)', () => {
    const home = join(tmp, 'home');
    const pkgRoot = join(tmp, 'checkout', 'packages', 'client');
    fakePackage(pkgRoot);
    const result = ensureStableRuntime({ pkgRoot, home });
    assert.equal(result.installed, false);
    assert.equal(result.copied, false);
    assert.equal(result.root, realpathSync(pkgRoot));
    assert.ok(!existsSync(runtimeBaseDir(home)));
  });
});

describe('uninstallService', () => {
  function fakeRun(calls) {
    return async (command, args) => {
      calls.push([command, ...args].join(' '));
      return { status: 'ok', output: '' };
    };
  }

  test('macOS: boots out, removes plist + runtime, keeps client.env', async () => {
    const home = join(tmp, 'home');
    const plist = launchAgentPlistPath(home);
    mkdirSync(join(home, 'Library', 'LaunchAgents'), { recursive: true });
    writeFileSync(plist, '<plist/>\n');
    const runtimeDir = runtimeBaseDir(home);
    mkdirSync(join(runtimeDir, '0.1.0'), { recursive: true });
    writeFileSync(join(runtimeDir, '0.1.0', 'x.js'), 'x');
    const envFile = join(home, '.config', 't3-board', 'client.env');
    mkdirSync(join(home, '.config', 't3-board'), { recursive: true });
    writeFileSync(envFile, 'BOARD_PEER_SECRET=s\n', { mode: 0o600 });

    const calls = [];
    const logs = [];
    const result = await uninstallService({
      home,
      platform: 'darwin',
      uid: 501,
      run: fakeRun(calls),
      log: (line) => logs.push(line),
    });
    assert.deepEqual(calls, ['launchctl bootout gui/501/com.t3.bridge-client']);
    assert.ok(!existsSync(plist));
    assert.ok(!existsSync(runtimeDir));
    assert.ok(existsSync(envFile), 'client.env must be kept');
    assert.equal(result.envFile, envFile);
    assert.ok(result.removed.includes(plist));
  });

  test('Linux: disables unit, removes unit file + runtime', async () => {
    const home = join(tmp, 'home');
    const unit = systemdUnitPath(home);
    mkdirSync(join(home, '.config', 'systemd', 'user'), { recursive: true });
    writeFileSync(unit, '[Unit]\n');
    const calls = [];
    await uninstallService({
      home,
      platform: 'linux',
      uid: 1000,
      run: fakeRun(calls),
      log: () => {},
    });
    assert.equal(calls[0], 'systemctl --user disable --now t3-bridge-client');
    assert.ok(calls.includes('systemctl --user daemon-reload'));
    assert.ok(!existsSync(unit));
  });
});

describe('coordinate CLI dispatcher', () => {
  const run = (args, extraEnv = {}) =>
    spawnSync(process.execPath, [MAIN, ...args], {
      encoding: 'utf8',
      timeout: 15_000,
      env: { ...process.env, ...extraEnv },
    });

  test('--help lists subcommands, exit 0', () => {
    const res = run(['--help']);
    assert.equal(res.status, 0, res.stderr);
    for (const word of ['setup', 'start', 'status', 'uninstall', 'hook']) {
      assert.ok(res.stdout.includes(word), `--help missing ${word}`);
    }
  });

  test('--version prints semver', () => {
    const res = run(['--version']);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /^coordinate \d+\.\d+\.\d+\n$/);
  });

  test('unknown command fails cleanly (no stack trace)', () => {
    const res = run(['bogus']);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /unknown command "bogus"/);
    assert.ok(!/node:internal|at Object\.|at Module\./.test(res.stderr), res.stderr);
  });

  test('status against a dead port fails cleanly, exit 1', async () => {
    const port = await freePort();
    const res = run(['status', '--port', String(port)]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, new RegExp(`not reachable at http://127\\.0\\.0\\.1:${port}/`));
    assert.ok(!/node:internal|at Object\./.test(res.stderr), res.stderr);
  });

  test('status against a live daemon stub reports connected, exit 0', async () => {
    const server = createServer((req, res) => {
      if (req.url === '/api/state') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ connected: true, serverUrl: 'wss://relay.example.com/link', status: { instanceId: 'inst-1' } }));
      } else {
        res.writeHead(404).end();
      }
    });
    await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
    try {
      // Async spawn: spawnSync would block this process and starve the stub server.
      const res = await new Promise((resolvePromise) => {
        execFile(
          process.execPath,
          [MAIN, 'status', '--port', String(server.address().port)],
          { timeout: 15_000 },
          (error, stdout, stderr) =>
            resolvePromise({ status: error ? (error.code ?? 1) : 0, stdout, stderr }),
        );
      });
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, /connected: yes/);
      assert.match(res.stdout, /wss:\/\/relay\.example\.com\/link/);
      assert.match(res.stdout, /inst-1/);
    } finally {
      await new Promise((resolvePromise) => server.close(resolvePromise));
    }
  });

  test('hook with no daemon is fail-open (exit 0, no output)', async () => {
    const port = await freePort();
    const res = run(['hook', '--mode', 'plain', '--port', String(port)]);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, '');
  });
});

function escapeRe(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function freePort() {
  const server = createServer();
  await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
  const { port } = server.address();
  await new Promise((resolvePromise) => server.close(resolvePromise));
  return port;
}
