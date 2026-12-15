import { spawn } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';

/**
 * OS-service unit builders, stable-runtime installation, and uninstall.
 *
 * Pure/text builders and temp-home-friendly helpers live here (not in
 * setup.ts, which runs its wizard on import) so unit tests can exercise
 * launchd/systemd generation and the runtime copy without touching the
 * real home directory or service manager.
 */

export interface RunResult {
  status: 'missing' | 'ok' | 'failed';
  output: string;
}

/** Run a command quietly with a timeout; never rejects. */
export function runCaptureCommand(
  command: string,
  args: string[],
  timeoutMs: number,
): Promise<RunResult> {
  return new Promise<RunResult>((resolvePromise) => {
    let output = '';
    let settled = false;
    const finish = (result: RunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(result);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      resolvePromise({ status: 'missing', output });
      return;
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish({ status: 'failed', output: `${output}\ntimed out after ${timeoutMs / 1000}s` });
    }, timeoutMs);
    const collect = (chunk: Buffer) => {
      if (output.length < 4_000) output += chunk.toString('utf8');
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    child.on('error', (error: NodeJS.ErrnoException) => {
      finish({ status: error.code === 'ENOENT' ? 'missing' : 'failed', output: error.message });
    });
    child.on('close', (code) => {
      finish({ status: code === 0 ? 'ok' : 'failed', output });
    });
  });
}

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export const LAUNCHD_LABEL = 'com.t3.bridge-client';
export const SYSTEMD_UNIT = 't3-bridge-client';

export function launchAgentPlistPath(home: string): string {
  return join(home, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);
}

export function systemdUnitPath(home: string): string {
  return join(home, '.config', 'systemd', 'user', `${SYSTEMD_UNIT}.service`);
}

export function buildLaunchdPlist(args: {
  nodeBin: string;
  clientEntry: string;
  workingDir: string;
  envFile: string;
  home: string;
}): string {
  const logDir = join(args.home, 'Library', 'Logs', 't3-board');
  const stdoutLog = join(logDir, 'bridge-client.stdout.log');
  const stderrLog = join(logDir, 'bridge-client.stderr.log');
  const pathValue = `${dirname(args.nodeBin)}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`;

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '\t<key>Label</key>',
    `\t<string>${LAUNCHD_LABEL}</string>`,
    '',
    '\t<key>ProgramArguments</key>',
    '\t<array>',
    `\t\t<string>${escapeXml(args.nodeBin)}</string>`,
    `\t\t<string>${escapeXml(args.clientEntry)}</string>`,
    '\t</array>',
    '',
    '\t<key>WorkingDirectory</key>',
    `\t<string>${escapeXml(args.workingDir)}</string>`,
    '',
    '\t<key>EnvironmentVariables</key>',
    '\t<dict>',
    '\t\t<key>BOARD_ENV_FILE</key>',
    `\t\t<string>${escapeXml(args.envFile)}</string>`,
    '\t\t<key>PATH</key>',
    `\t\t<string>${escapeXml(pathValue)}</string>`,
    '\t</dict>',
    '',
    '\t<key>RunAtLoad</key>',
    '\t<true/>',
    '',
    '\t<key>KeepAlive</key>',
    '\t<true/>',
    '',
    '\t<key>ThrottleInterval</key>',
    '\t<integer>10</integer>',
    '',
    '\t<key>ProcessType</key>',
    '\t<string>Background</string>',
    '',
    '\t<key>StandardOutPath</key>',
    `\t<string>${escapeXml(stdoutLog)}</string>`,
    '',
    '\t<key>StandardErrorPath</key>',
    `\t<string>${escapeXml(stderrLog)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

/** systemd splits ExecStart on whitespace; double-quote words containing spaces or quotes. */
function systemdWord(value: string): string {
  return /[\s"]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value;
}

export function buildSystemdUnit(args: {
  nodeBin: string;
  clientEntry: string;
  workingDir: string;
  envFile: string;
}): string {
  return [
    '[Unit]',
    'Description=Coordinate client (local MCP bridge)',
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `WorkingDirectory=${args.workingDir}`,
    `EnvironmentFile=${args.envFile}`,
    `ExecStart=${systemdWord(args.nodeBin)} ${systemdWord(args.clientEntry)}`,
    'Restart=on-failure',
    'RestartSec=5',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

// ------------------------------------------------------------------ runtime

export function runtimeBaseDir(home: string): string {
  return join(home, '.local', 'share', 'coordinate', 'runtime');
}

export function packageVersion(pkgRoot: string): string {
  try {
    const parsed = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8')) as {
      version?: unknown;
    };
    return typeof parsed.version === 'string' && parsed.version ? parsed.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

export interface StableRuntime {
  /** Directory the service/hooks should point at (stable copy, or the package itself). */
  root: string;
  entry: string;
  hookScript: string;
  /** True when the package lives under node_modules (global install or npx cache). */
  installed: boolean;
  /** True when this call copied the package into the stable location. */
  copied: boolean;
  /** True when a previous copy was reused as-is. */
  reused: boolean;
}

const RUNTIME_MARKER = '.coordinate-runtime.json';

/**
 * Services and harness hook commands must never point into an npx cache or
 * global prefix (both disappear on cleanup/upgrade). So when setup runs
 * from an installed package (any path containing node_modules), copy the
 * whole package — node_modules included, symlinks dereferenced — to
 * ~/.local/share/coordinate/runtime/<version> and point everything there.
 * The copy is self-contained: `npm uninstall -g` afterwards cannot break
 * the running service. Repo checkouts (packages/client) keep the old
 * behavior of pointing into the checkout.
 */
export function ensureStableRuntime(args: { pkgRoot: string; home: string }): StableRuntime {
  let realRoot = args.pkgRoot;
  try {
    realRoot = realpathSync(args.pkgRoot);
  } catch {
    // Fall through with the unresolved path.
  }
  const entry = join(realRoot, 'dist', 'index.js');
  const hookScript = join(realRoot, 'dist', 'cli', 'hook.js');
  const installed = realRoot.split(sep).includes('node_modules');
  if (!installed) {
    return { root: realRoot, entry, hookScript, installed, copied: false, reused: false };
  }

  const version = packageVersion(realRoot);
  const stableRoot = join(runtimeBaseDir(args.home), version);
  const stableEntry = join(stableRoot, 'dist', 'index.js');
  const stableHook = join(stableRoot, 'dist', 'cli', 'hook.js');
  if (realRoot === stableRoot) {
    return { root: stableRoot, entry: stableEntry, hookScript: stableHook, installed, copied: false, reused: true };
  }
  if (existsSync(join(stableRoot, RUNTIME_MARKER)) && existsSync(stableEntry)) {
    return { root: stableRoot, entry: stableEntry, hookScript: stableHook, installed, copied: false, reused: true };
  }

  const tmpRoot = `${stableRoot}.tmp-${process.pid}`;
  rmSync(tmpRoot, { recursive: true, force: true });
  mkdirSync(dirname(stableRoot), { recursive: true });
  cpSync(realRoot, tmpRoot, {
    recursive: true,
    dereference: true,
    filter: (source) => basename(source) !== '.git',
  });
  writeFileSync(
    join(tmpRoot, RUNTIME_MARKER),
    `${JSON.stringify({ version, source: realRoot, installedAt: new Date().toISOString() }, null, 2)}\n`,
    'utf8',
  );
  rmSync(stableRoot, { recursive: true, force: true });
  renameSync(tmpRoot, stableRoot);
  return { root: stableRoot, entry: stableEntry, hookScript: stableHook, installed, copied: true, reused: false };
}

// ---------------------------------------------------------------- uninstall

export interface UninstallResult {
  removed: string[];
  envFile: string;
  runtimeDir: string;
}

export async function uninstallService(args: {
  home: string;
  platform: string;
  uid: number;
  run: (command: string, commandArgs: string[], timeoutMs: number) => Promise<RunResult>;
  log: (line: string) => void;
}): Promise<UninstallResult> {
  const { home, platform, run, log } = args;
  const removed: string[] = [];

  if (platform === 'darwin') {
    const target = `gui/${args.uid}/${LAUNCHD_LABEL}`;
    const result = await run('launchctl', ['bootout', target], 5_000);
    log(result.status === 'ok' ? `Stopped ${LAUNCHD_LABEL} (launchctl bootout).` : `launchctl bootout ${target}: not loaded or failed; continuing.`);
    const plist = launchAgentPlistPath(home);
    if (existsSync(plist)) {
      rmSync(plist, { force: true });
      removed.push(plist);
      log(`Removed ${plist}`);
    }
  } else if (platform === 'linux') {
    const result = await run('systemctl', ['--user', 'disable', '--now', SYSTEMD_UNIT], 10_000);
    log(result.status === 'ok' ? `Stopped and disabled ${SYSTEMD_UNIT} (systemctl --user).` : `systemctl --user disable --now ${SYSTEMD_UNIT}: not loaded or failed; continuing.`);
    const unit = systemdUnitPath(home);
    if (existsSync(unit)) {
      rmSync(unit, { force: true });
      removed.push(unit);
      log(`Removed ${unit}`);
    }
    await run('systemctl', ['--user', 'daemon-reload'], 10_000);
  } else {
    log(`No OS service to remove on platform ${platform}.`);
  }

  const runtimeDir = join(home, '.local', 'share', 'coordinate', 'runtime');
  if (existsSync(runtimeDir)) {
    rmSync(runtimeDir, { recursive: true, force: true });
    removed.push(runtimeDir);
    log(`Removed stable runtime copies in ${runtimeDir}`);
  }

  const envFile = join(home, '.config', 't3-board', 'client.env');
  return { removed, envFile, runtimeDir };
}

/** Lines telling the user how to clean up harness wiring by hand. */
export function harnessRemovalHints(home: string): string[] {
  return [
    'Harness configs were left untouched. To remove Coordinate from them:',
    `  Claude Code:  remove the t3-board MCP server and the hook.js PostToolUse/Stop hooks from ${join(home, '.claude', 'settings.json')}`,
    `  Codex:        remove the t3-board MCP server and hook.js hooks from ${join(home, '.codex', 'hooks.json')} and ${join(home, '.codex', 'config.toml')}`,
    `  OpenCode:     remove mcp t3-board from ${join(home, '.config', 'opencode', 'opencode.json')} and delete ${join(home, '.config', 'opencode', 'plugins', 't3-board.js')}`,
    `  Antigravity:  remove t3-board from ${join(home, '.gemini', 'config', 'mcp_config.json')} and ${join(home, '.gemini', 'config', 'hooks.json')}`,
    `  T3 Code:      remove t3-board from mcpServers in ${join(home, '.t3', 'userdata', 'settings.json')}`,
    `Your config (with the peer secret) is kept at ${join(home, '.config', 't3-board', 'client.env')} — delete it to remove the secret.`,
  ];
}
