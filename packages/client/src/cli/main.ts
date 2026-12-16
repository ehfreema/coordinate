#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  harnessRemovalHints,
  runCaptureCommand,
  uninstallService,
} from './service.js';

/**
 * `coordinate` bin dispatcher. Subcommands delegate to the existing entry
 * points so behavior stays identical to the repo layout:
 *   setup     -> dist/cli/setup.js (wizard; argv is adjusted before import)
 *   connect   -> same wizard with --device-code (browser approval, no secret)
 *   start     -> dist/index.js (daemon, foreground)
 *   hook      -> dist/cli/hook.js (spawned; hooks call this or hook.js)
 *   status    -> GET /api/state on the local daemon
 *   uninstall -> remove the OS service (launchd/systemd/logon task) + runtime copies
 */

const HELP_TEXT = [
  'Coordinate client (coordinate-agent)',
  '',
  'Usage:',
  '  coordinate connect --relay <https://...>   Approve in the browser (no secret, recommended)',
  '  coordinate setup --url <wss://...> --secret <secret> [options]',
  '  coordinate start            Run the client daemon in the foreground',
  '  coordinate status           Show daemon state (--port <n>)',
  '  coordinate uninstall        Remove the OS service and stable runtime copies',
  '  coordinate hook [options]   Harness hook entrypoint (see `coordinate hook --help` via hook.js modes)',
  '  coordinate --version        Print the client version',
  '',
  'Run `coordinate setup --help` for setup options.',
  'One-liner install:  npx -y coordinate-agent@latest setup --url <wss://...> --secret <secret>',
].join('\n');

function packageVersion(): string {
  try {
    const pkgPath = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json');
    const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown };
    return typeof parsed.version === 'string' && parsed.version ? parsed.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

function configuredPort(args: string[]): number {
  const eq = args.find((a) => a.startsWith('--port='));
  const at = args.indexOf('--port');
  const raw = eq?.slice('--port='.length) ?? (at >= 0 ? args[at + 1] : undefined);
  if (raw !== undefined) {
    const port = Number(raw);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) return port;
  }
  const envPort = Number(process.env.BOARD_CLIENT_PORT ?? '');
  if (Number.isInteger(envPort) && envPort >= 1 && envPort <= 65535) return envPort;
  const envFile = process.env.BOARD_ENV_FILE ?? join(homedir(), '.config', 't3-board', 'client.env');
  try {
    const match = /^\s*BOARD_CLIENT_PORT=(\d+)\s*$/m.exec(readFileSync(envFile, 'utf8'));
    const port = match ? Number(match[1]) : NaN;
    if (Number.isInteger(port) && port >= 1 && port <= 65535) return port;
  } catch {
    // No env file: fall through to the default.
  }
  return 4321;
}

async function cmdStatus(args: string[]): Promise<number> {
  const port = configuredPort(args);
  const url = `http://127.0.0.1:${port}/api/state`;
  let body: unknown;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(2_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    body = (await res.json()) as unknown;
  } catch {
    console.error(`coordinate: daemon not reachable at http://127.0.0.1:${port}/ (is it running? try: coordinate start)`);
    return 1;
  }
  const record = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  const connected = record['connected'] === true;
  console.log(`coordinate: daemon reachable at http://127.0.0.1:${port}/`);
  console.log(`  connected: ${connected ? 'yes' : 'no'}`);
  if (typeof record['serverUrl'] === 'string' && record['serverUrl']) {
    console.log(`  server:    ${record['serverUrl']}`);
  }
  const status = record['status'];
  if (typeof status === 'object' && status !== null) {
    const instanceId = (status as Record<string, unknown>)['instanceId'];
    if (typeof instanceId === 'string' && instanceId) console.log(`  instance:  ${instanceId}`);
  }
  return 0;
}

async function cmdUninstall(): Promise<number> {
  const getuid = (process as { getuid?: () => number }).getuid;
  const uid = getuid ? getuid.call(process) : 0;
  const result = await uninstallService({
    home: homedir(),
    platform: process.platform,
    uid,
    run: runCaptureCommand,
    log: (line) => console.log(line),
  });
  console.log('');
  for (const line of harnessRemovalHints(homedir())) console.log(line);
  if (result.removed.length === 0) {
    console.log(`Nothing removed (no service files or runtime copies found). Config kept at ${result.envFile}.`);
  }
  return 0;
}

async function main(): Promise<number> {
  const [command, ...rest] = process.argv.slice(2);

  if (command === '--help' || command === '-h' || command === 'help') {
    console.log(HELP_TEXT);
    return 0;
  }
  if (command === '--version' || command === '-v' || command === 'version') {
    console.log(`coordinate ${packageVersion()}`);
    return 0;
  }
  if (command === undefined) {
    console.log(HELP_TEXT);
    return 1;
  }

  switch (command) {
    case 'setup':
    case 'connect': {
      // setup.ts parses process.argv.slice(2); drop the subcommand first.
      // `connect` is the same wizard, defaulted to browser approval: the
      // relay mints the secret, so nothing is pasted or typed.
      process.argv.splice(2, 1);
      if (command === 'connect' && !rest.some((a) => a.startsWith('--relay') || a.startsWith('--url') || a.startsWith('--device-code'))) {
        process.argv.push('--device-code');
      }
      await import('./setup.js');
      return Number(process.exitCode ?? 0);
    }
    case 'start': {
      await import('../index.js');
      return 0;
    }
    case 'hook': {
      const hookScript = join(dirname(fileURLToPath(import.meta.url)), 'hook.js');
      const child = spawnSync(process.execPath, [hookScript, ...rest], { stdio: 'inherit' });
      return child.status ?? 0;
    }
    case 'status':
      return cmdStatus(rest);
    case 'uninstall':
      return cmdUninstall();
    default:
      console.error(`coordinate: unknown command "${command}".\nRun "coordinate --help" for usage.`);
      return 1;
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    console.error(`coordinate: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
