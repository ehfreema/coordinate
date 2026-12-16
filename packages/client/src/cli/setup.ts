import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { stableNodeBin } from './node-bin.js';
import { get as httpGet } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface, type Interface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { writeClientEnvFile } from './env-file.js';
import { wireHarnesses } from './harness/index.js';
import { isTrustAnswer } from './harness/codex-trust.js';
import {
  buildLaunchdPlist,
  buildSystemdUnit,
  buildWindowsLauncherVbs,
  buildWindowsRunnerCmd,
  ensureStableRuntime,
  launchAgentPlistPath,
  mayTakeOverLaunchdJob,
  systemdUnitPath,
  windowsRunnerPaths,
  LAUNCHD_LABEL,
  SYSTEMD_UNIT,
  WINDOWS_TASK_NAME,
} from './service.js';

/**
 * Coordinate client setup wizard.
 *
 * Self-contained on purpose: it writes ~/.config/t3-board/client.env via
 * ./env-file.js (it does NOT import saveClientEnv from ../config.js), so
 * this file builds and runs independently of the daemon's config module.
 * The env writer merges: it updates only the keys setup owns and keeps
 * every other user line (BOARD_WAKE_CMD, BOARD_NOTIFY, …) untouched.
 *
 * It prompts for any missing required value, writes the env file (mode
 * 600), installs a launchd (macOS), systemd --user (Linux), or logon
 * scheduled task (Windows) service that runs the client daemon, polls the
 * daemon's /api/state endpoint until it reports connected, and prints how
 * to connect an agent harness.
 *
 * The peer secret is never printed: it is only written to client.env.
 */

const DEFAULT_SERVER_URL = process.env.BOARD_SERVER_URL?.trim() || '';
const DEFAULT_PORT = 4321;
// A scheduled-task start on Windows goes wscript -> cmd -> node, which is
// slower than launchd/systemd, so give the first boot more room there.
const POLL_TIMEOUT_MS = process.platform === 'win32' ? 25_000 : 10_000;
const POLL_INTERVAL_MS = 500;
const POLL_REQUEST_TIMEOUT_MS = 1_500;

interface SetupOptions {
  url?: string;
  secret?: string;
  /** Relay origin (https://… or wss://…/link) for `--device-code`. */
  relay?: string;
  /** Approve in the browser instead of pasting a secret. */
  deviceCode?: boolean;
  port?: string;
  project?: string;
  noService: boolean;
  noOpen: boolean;
  noWire: boolean;
  noHooks: boolean;
  trustCodexHooks: boolean;
  help: boolean;
}

const HELP_TEXT = [
  'Coordinate client setup',
  '',
  'Installs the local client daemon: writes ~/.config/t3-board/client.env',
  '(mode 600), installs a launchd (macOS) / systemd user (Linux) / logon',
  'task (Windows) service, waits for the daemon to connect, and registers',
  'the MCP server in any detected Claude Code / Codex install.',
  '',
  'Usage:',
  '  coordinate setup [options]',
  '  npx -y coordinate-agent@latest setup [options]',
  '  node packages/client/dist/cli/setup.js [options]   (repo checkout)',
  '',
  'When run from an installed package (global or npx), setup first copies',
  'the client to ~/.local/share/coordinate/runtime/<version>/ and points',
  'the service and harness hooks at that stable copy, never at the',
  'ephemeral install location.',
  '',
  'Options:',
  `  --url <wss://...>   Server URL (e.g. wss://coordinate.example.com/link${DEFAULT_SERVER_URL ? `, default: ${DEFAULT_SERVER_URL}` : ''})`,
  '  --secret <secret>   Peer secret issued by the admin (prompted if omitted; never printed)',
  '  --relay <url>       Relay origin; signs in with a browser approval instead of a secret',
  '                      (e.g. https://coordinate.example.com). Alias: --device-code',
  '  --port <4321>       Optional: local MCP/GUI port if 4321 is busy (default: 4321)',
  '  --project <id>      Optional BOARD_PROJECT_ID override (auto-detected if omitted)',
  '  --no-service        Only write client.env; do not install/start the OS service',
  '  --no-open           Do not open the Web GUI in the default browser',
  '  --no-wire           Do not auto-register the MCP server in Claude Code / Codex / OpenCode / Antigravity / T3 Code',
  '  --no-hooks          Register MCP only; do not install real-time hooks / plugins',
  '  --trust-codex-hooks  Trust Coordinate\'s Codex hooks via the Codex app-server (non-interactive consent)',
  '  --help, -h          Show this help and exit',
  '',
  'Missing values are prompted on the terminal. The secret is stored only in',
  '~/.config/t3-board/client.env (mode 600) and is never echoed back.',
].join('\n');

function parseArgs(argv: string[]): SetupOptions {
  const options: SetupOptions = { noService: false, noOpen: false, noWire: false, noHooks: false, trustCodexHooks: false, help: false };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    const eqIndex = arg.indexOf('=');
    const flag = eqIndex > 0 ? arg.slice(0, eqIndex) : arg;
    const inlineValue = eqIndex > 0 ? arg.slice(eqIndex + 1) : undefined;

    const takeValue = (name: string): string => {
      if (inlineValue !== undefined) {
        if (inlineValue === '') {
          throw new Error(`Option ${name} requires a value.`);
        }
        return inlineValue;
      }
      const next = argv[i + 1];
      if (next === undefined) {
        throw new Error(`Option ${name} requires a value.`);
      }
      i += 1;
      return next;
    };

    switch (flag) {
      case '--url':
        options.url = takeValue('--url');
        break;
      case '--secret':
        options.secret = takeValue('--secret');
        break;
      case '--relay':
        options.relay = takeValue('--relay');
        options.deviceCode = true;
        break;
      case '--device-code':
        options.deviceCode = true;
        break;
      case '--port':
        options.port = takeValue('--port');
        break;
      case '--project':
        options.project = takeValue('--project');
        break;
      case '--no-service':
        options.noService = true;
        break;
      case '--no-open':
        options.noOpen = true;
        break;
      case '--no-wire':
        options.noWire = true;
        break;
      case '--no-hooks':
        options.noHooks = true;
        break;
      case '--trust-codex-hooks':
        options.trustCodexHooks = true;
        break;
      case '--help':
      case '-h':
        options.help = true;
        break;
      default:
        throw new Error(`Unknown option: ${arg}. Run with --help for usage.`);
    }
  }

  return options;
}

function normalizeServerUrl(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!trimmed.startsWith('ws://') && !trimmed.startsWith('wss://')) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return null;
  } catch {
    return null;
  }
  return trimmed;
}

function normalizePort(value: string): number | null {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const port = Number(trimmed);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return port;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}

function runCommand(command: string, args: string[], options?: { quiet?: boolean }): Promise<void> {
  return new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, { stdio: options?.quiet ? 'ignore' : 'inherit' });
    child.on('error', rejectPromise);
    child.on('close', (code, signal) => {
      if (code === 0) {
        resolvePromise();
      } else {
        rejectPromise(
          new Error(
            `${command} ${args.join(' ')} failed (exit ${code ?? signal ?? 'unknown'})`,
          ),
        );
      }
    });
  });
}

const WIRE_TIMEOUT_MS = 10_000;

interface CaptureResult {
  status: 'missing' | 'ok' | 'failed';
  output: string;
}

/** Run a command quietly with a timeout; never rejects. */
function runCapture(command: string, args: string[], timeoutMs: number): Promise<CaptureResult> {
  return new Promise<CaptureResult>((resolvePromise) => {
    let output = '';
    let settled = false;
    const finish = (result: CaptureResult) => {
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


function openBrowser(url: string): void {
  let command: string;
  if (process.platform === 'darwin') {
    command = 'open';
  } else if (process.platform === 'linux') {
    command = 'xdg-open';
  } else if (process.platform === 'win32') {
    command = 'cmd';
    try {
      const child = spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' });
      child.on('error', () => {});
      child.unref();
    } catch {
      // Best-effort; the URL was already printed.
    }
    return;
  } else {
    return;
  }
  try {
    const child = spawn(command, [url], { detached: true, stdio: 'ignore' });
    child.on('error', () => {
      // Headless machine or no opener installed — the URL was already printed.
    });
    child.unref();
  } catch {
    // Ignore: opening the browser is best-effort.
  }
}

function httpGetBody(url: string): Promise<{ statusCode: number; body: string }> {
  return new Promise<{ statusCode: number; body: string }>((resolvePromise, rejectPromise) => {
    const request = httpGet(url, (response) => {
      response.setEncoding('utf8');
      const chunks: string[] = [];
      response.on('data', (chunk: string) => {
        chunks.push(chunk);
      });
      response.on('end', () => {
        resolvePromise({ statusCode: response.statusCode ?? 0, body: chunks.join('') });
      });
    });
    request.setTimeout(POLL_REQUEST_TIMEOUT_MS, () => {
      request.destroy(new Error('Request timed out'));
    });
    request.on('error', rejectPromise);
  });
}

interface PollResult {
  reachable: boolean;
  connected: boolean;
  instanceId?: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

function findInstanceId(record: Record<string, unknown>): string | undefined {
  for (const key of ['instanceId', 'instance_id']) {
    const value = record[key];
    if (typeof value === 'string' && value) return value;
  }
  for (const value of Object.values(record)) {
    const nested = asRecord(value);
    if (nested) {
      const found = findInstanceId(nested);
      if (found) return found;
    }
  }
  return undefined;
}

function extractState(parsed: unknown): PollResult {
  const record = asRecord(parsed);
  if (!record) return { reachable: true, connected: false };
  const instanceId = findInstanceId(record);
  const connectedFlag =
    record['connected'] === true || record['status'] === 'connected';
  return {
    reachable: true,
    connected: connectedFlag || instanceId !== undefined,
    instanceId,
  };
}

async function pollState(port: number): Promise<PollResult> {
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  let reachable = false;

  for (;;) {
    try {
      const { statusCode, body } = await httpGetBody(`http://127.0.0.1:${port}/api/state`);
      if (statusCode >= 200 && statusCode < 300) {
        reachable = true;
        let parsed: unknown = null;
        try {
          parsed = JSON.parse(body) as unknown;
        } catch {
          parsed = null;
        }
        const result = extractState(parsed);
        if (result.connected) return { ...result, reachable: true };
      }
    } catch {
      // Daemon not up yet — keep polling until the deadline.
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(POLL_INTERVAL_MS, remaining));
  }

  return { reachable, connected: false };
}

/** `https://host`, `https://host/link`, `wss://host/link` → `https://host`. */
function normalizeRelayOrigin(raw: string | undefined): string | null {
  const value = (raw ?? '').trim();
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    try {
      url = new URL(`https://${value}`);
    } catch {
      return null;
    }
  }
  const scheme = url.protocol === 'wss:' || url.protocol === 'https:' ? 'https' : 'http';
  if (url.protocol !== 'wss:' && url.protocol !== 'ws:' && url.protocol !== 'https:' && url.protocol !== 'http:') {
    return null;
  }
  const path = url.pathname.replace(/\/link$/, '').replace(/\/$/, '');
  return `${scheme}://${url.host}${path}`;
}

interface DeviceApproval {
  serverUrl: string;
  peerSecret: string;
  instanceId: string;
  workspaceId: string;
}

/**
 * Device-code sign-in: the relay hands out a short code, the browser shows it
 * for one click of "Approve", and this machine collects its own secret once.
 * The secret never appears on screen and never enters shell history.
 */
async function deviceLogin(origin: string, options: { noOpen: boolean }): Promise<DeviceApproval> {
  const started = await fetch(`${origin}/api/device/start`, { method: 'POST' });
  if (!started.ok) {
    throw new Error(`Could not start sign-in (${started.status}). Is ${origin} a Coordinate relay?`);
  }
  const start = (await started.json()) as {
    deviceId?: string;
    code?: string;
    verificationUrl?: string;
    expiresIn?: number;
  };
  if (!start.deviceId || !start.verificationUrl) {
    throw new Error('The relay did not return a sign-in code. Update it and try again.');
  }
  if (!options.noOpen) openBrowser(start.verificationUrl);
  console.log(`Approve code ${start.code ?? ''} in your browser: ${start.verificationUrl}`);
  console.log('Waiting for approval…');

  const deadline = Date.now() + ((start.expiresIn ?? 900) * 1000);
  let lastStatus = 'pending';
  while (Date.now() < deadline) {
    await sleep(2_000);
    let polled: Response;
    try {
      polled = await fetch(`${origin}/api/device/poll?deviceId=${encodeURIComponent(start.deviceId)}`);
    } catch {
      continue; // transient network blip: keep waiting
    }
    if (!polled.ok) continue;
    const state = (await polled.json()) as {
      status?: string;
      peerSecret?: string;
      instanceId?: string;
      workspaceId?: string;
    };
    lastStatus = state.status ?? lastStatus;
    if (state.status === 'approved' && state.peerSecret && state.instanceId && state.workspaceId) {
      return {
        serverUrl: `${origin.replace(/^http/, 'ws')}/link`,
        peerSecret: state.peerSecret,
        instanceId: state.instanceId,
        workspaceId: state.workspaceId,
      };
    }
    if (state.status === 'expired' || state.status === 'claimed') break;
  }
  throw new Error(
    lastStatus === 'expired'
      ? 'The approval code expired. Run setup again.'
      : 'Timed out waiting for approval. Run setup again.',
  );
}

function logHint(envFile: string): string {
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Logs', 't3-board', 'bridge-client.stderr.log');
  }
  if (process.platform === 'linux') {
    return 'journalctl --user -u t3-bridge-client -f';
  }
  if (process.platform === 'win32') {
    return windowsRunnerPaths(homedir()).log;
  }
  return `the terminal where you started it (BOARD_ENV_FILE=${envFile})`;
}

function manualStartCommand(envFile: string, nodeBin: string, clientEntry: string): string {
  if (process.platform === 'win32') {
    return `cmd /c "set \"BOARD_ENV_FILE=${envFile}\" && \"${nodeBin}\" \"${clientEntry}\""`;
  }
  return `BOARD_ENV_FILE=${envFile} ${nodeBin} ${clientEntry}`;
}

async function installLaunchdService(args: {
  nodeBin: string;
  clientEntry: string;
  workingDir: string;
  envFile: string;
}): Promise<void> {
  const home = homedir();
  const launchAgentsDir = join(home, 'Library', 'LaunchAgents');
  const logDir = join(home, 'Library', 'Logs', 't3-board');
  mkdirSync(launchAgentsDir, { recursive: true });
  mkdirSync(logDir, { recursive: true });

  const plistPath = launchAgentPlistPath(home);
  const plist = buildLaunchdPlist({
    nodeBin: args.nodeBin,
    clientEntry: args.clientEntry,
    workingDir: args.workingDir,
    envFile: args.envFile,
    home,
  });

  writeFileSync(plistPath, plist, { encoding: 'utf8' });
  console.log(`Wrote launchd agent: ${plistPath}`);

  const getuid = (process as { getuid?: () => number }).getuid;
  const uid = getuid ? getuid.call(process) : 0;

  const target = `gui/${uid}/${LAUNCHD_LABEL}`;

  // Never steal the label from another install. A second copy (a test run, a
  // per-user HOME, a stale tree) shares the label; booting it out would stop
  // the client the person is actually using. Only take over when the loaded
  // job belongs to this install, or when it exists but is not running.
  const loaded = await runCapture('launchctl', ['print', target], 3_000);
  if (loaded.status === 'ok') {
    const verdict = mayTakeOverLaunchdJob({
      loadedPath: /^\s*path = (.+)$/m.exec(loaded.output)?.[1]?.trim() ?? '',
      plistPath,
      running: /^\s*state = running$/m.test(loaded.output),
    });
    if (!verdict.takeOver) {
      console.log(`${verdict.reason}; leaving it alone.`);
      console.log('Stop that copy first if you meant to replace it.');
      return;
    }
  }

  try {
    await runCommand('launchctl', ['bootout', target], { quiet: true });
  } catch {
    // Not loaded yet — bootstrap below installs it fresh.
  }
  // bootout is asynchronous: bootstrapping while the old job is still going away fails
  // with "Input/output error". Wait until launchd no longer knows the label.
  for (let i = 0; i < 20; i++) {
    const loaded = await runCapture('launchctl', ['print', target], 3_000);
    if (loaded.status !== 'ok') break;
    await sleep(250);
  }
  let lastError: unknown;
  let started = false;
  for (let attempt = 1; attempt <= 4 && !started; attempt++) {
    try {
      await runCommand('launchctl', ['bootstrap', `gui/${uid}`, plistPath]);
      started = true;
    } catch (error) {
      lastError = error;
      await sleep(500 * attempt);
    }
  }
  if (!started) {
    // Already loaded after all (race with bootout): restart it so it reads the new config.
    try {
      await runCommand('launchctl', ['kickstart', '-k', target]);
    } catch {
      throw lastError instanceof Error ? lastError : new Error('launchctl bootstrap failed');
    }
  }
  console.log(`Started ${LAUNCHD_LABEL} via launchd (bootstrap).`);
}

async function installSystemdService(args: {
  nodeBin: string;
  clientEntry: string;
  workingDir: string;
  envFile: string;
}): Promise<void> {
  const unitPath = systemdUnitPath(homedir());
  mkdirSync(dirname(unitPath), { recursive: true });

  const unit = buildSystemdUnit({
    nodeBin: args.nodeBin,
    clientEntry: args.clientEntry,
    workingDir: args.workingDir,
    envFile: args.envFile,
  });

  writeFileSync(unitPath, unit, { encoding: 'utf8' });
  console.log(`Wrote systemd user unit: ${unitPath}`);

  await runCommand('systemctl', ['--user', 'daemon-reload']);
  await runCommand('systemctl', ['--user', 'enable', '--now', SYSTEMD_UNIT]);
  console.log(`Started ${SYSTEMD_UNIT} via systemd (--user enable --now).`);
}

/**
 * Windows: a logon scheduled task runs a hidden VBScript shim that starts a
 * `.cmd` with BOARD_ENV_FILE set. No admin rights (LIMITED), no console
 * window, and it survives reboots — the closest equivalent to launchd and
 * systemd --user without a separate service wrapper binary.
 */
async function installWindowsService(args: {
  nodeBin: string;
  clientEntry: string;
  workingDir: string;
  envFile: string;
}): Promise<void> {
  const home = homedir();
  const runner = windowsRunnerPaths(home, process.env.LOCALAPPDATA);
  mkdirSync(runner.dir, { recursive: true });

  writeFileSync(
    runner.cmd,
    buildWindowsRunnerCmd({
      nodeBin: args.nodeBin,
      clientEntry: args.clientEntry,
      envFile: args.envFile,
      logFile: runner.log,
      workingDir: args.workingDir,
    }),
    { encoding: 'utf8' },
  );
  writeFileSync(runner.vbs, buildWindowsLauncherVbs(runner.cmd), { encoding: 'utf8' });
  console.log(`Wrote Windows runner: ${runner.cmd}`);

  const wscript = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wscript.exe');
  const taskCommand = `"${wscript}" "${runner.vbs}"`;

  await runCapture('schtasks', ['/End', '/TN', WINDOWS_TASK_NAME], 10_000);
  const create = await runCapture(
    'schtasks',
    ['/Create', '/TN', WINDOWS_TASK_NAME, '/TR', taskCommand, '/SC', 'ONLOGON', '/RL', 'LIMITED', '/F'],
    WIRE_TIMEOUT_MS,
  );
  if (create.status !== 'ok') {
    throw new Error(`schtasks /Create failed: ${create.output.trim() || create.status}`);
  }
  console.log(`Registered logon task "${WINDOWS_TASK_NAME}" (Task Scheduler).`);

  const started = await runCapture('schtasks', ['/Run', '/TN', WINDOWS_TASK_NAME], 10_000);
  if (started.status === 'ok') {
    console.log(`Started "${WINDOWS_TASK_NAME}" (it also starts automatically at every logon).`);
  } else {
    console.log(
      `Registered "${WINDOWS_TASK_NAME}" but could not start it now: ${started.output.trim() || started.status}`,
    );
  }
}

async function main(): Promise<void> {
  let options: SetupOptions;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
    return;
  }

  if (options.help) {
    console.log(HELP_TEXT);
    return;
  }

  const home = homedir();
  const envDir = join(home, '.config', 't3-board');
  const envFile = join(envDir, 'client.env');

  // This file compiles to <pkg>/dist/cli/setup.js. From an installed
  // package (global prefix or npx cache) setup first copies the package
  // to ~/.local/share/coordinate/runtime/<version>/ so the service and
  // hooks point at a stable path; from a repo checkout it points into
  // the checkout as before (working dir stays the repo root there).
  const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const repoRoot = resolve(pkgRoot, '../..');
  const nodeBin = stableNodeBin();

  console.log('Coordinate client setup');

  let serverUrl = '';
  let secret = '';
  // Set by browser approval: lets the post-install poll tell "this machine
  // connected" apart from "some other client already owns the port".
  let expectedInstanceId: string | undefined;
  let port = DEFAULT_PORT;
  let projectId: string | undefined = options.project?.trim() || undefined;

  // Non-interactive (e.g. `curl ... | sh -s -- --url ... --secret ...`): when
  // url + secret are given and stdin is not a TTY, the port silently defaults
  // instead of prompting, so the wizard never waits on readline.
  const needsPrompt =
    options.url === undefined ||
    options.secret === undefined ||
    (options.port === undefined && Boolean(process.stdin.isTTY));
  const rl: Interface | undefined = needsPrompt
    ? createInterface({ input: process.stdin, output: process.stdout })
    : undefined;

  try {
    const inputClosedError = () =>
      new Error(
        'Input closed before all required values were provided. ' +
          'Re-run in a terminal or pass --url, --secret and --port flags.',
      );

    // Piped stdin: readline emits every buffered line immediately, so
    // sequential rl.question() calls would lose lines that arrive before
    // the next question is registered. Queue lines via the async iterator
    // instead; interactive terminals use rl.question() below.
    const lineState: {
      queue: string[];
      eof: boolean;
      pending: ((line: string | null) => void) | null;
    } = { queue: [], eof: false, pending: null };
    if (rl && !process.stdin.isTTY) {
      void (async () => {
        try {
          for await (const line of rl) {
            if (lineState.pending) {
              const pending = lineState.pending;
              lineState.pending = null;
              pending(line);
            } else {
              lineState.queue.push(line);
            }
          }
        } catch {
          // Treat a stream error like EOF; ask() reports it clearly.
        }
        lineState.eof = true;
        if (lineState.pending) {
          const pending = lineState.pending;
          lineState.pending = null;
          pending(null);
        }
      })();
    }

    const ask = async (prompt: string): Promise<string> => {
      if (!rl) throw new Error('Internal error: no terminal prompt available.');

      if (process.stdin.isTTY) {
        return await new Promise<string>((resolvePromise, rejectPromise) => {
          const onClose = () => {
            rejectPromise(inputClosedError());
          };
          rl.once('close', onClose);
          rl.question(prompt).then(
            (answer) => {
              rl.off('close', onClose);
              resolvePromise(answer);
            },
            (error: unknown) => {
              rl.off('close', onClose);
              rejectPromise(error instanceof Error ? error : new Error(String(error)));
            },
          );
        });
      }

      process.stdout.write(prompt);
      let line: string | null;
      if (lineState.queue.length > 0) {
        line = lineState.queue.shift() as string;
      } else if (lineState.eof) {
        line = null;
      } else {
        line = await new Promise<string | null>((resolvePromise) => {
          lineState.pending = resolvePromise;
        });
      }
      if (line === null) throw inputClosedError();
      return line;
    };

    // Browser approval (`--relay` / `--device-code`): the relay mints this
    // machine's own secret once the human clicks Approve, so no secret is
    // copied, typed, or pasted anywhere.
    if (options.deviceCode) {
      const relayOrigin = normalizeRelayOrigin(options.relay ?? options.url ?? DEFAULT_SERVER_URL);
      if (!relayOrigin) {
        throw new Error(
          'Invalid --relay: expected https://coordinate.example.com or wss://coordinate.example.com/link.',
        );
      }
      console.log(`Opening ${relayOrigin}/device to approve this machine…`);
      const approved = await deviceLogin(relayOrigin, { noOpen: options.noOpen });
      serverUrl = approved.serverUrl;
      secret = approved.peerSecret;
      expectedInstanceId = approved.instanceId;
      console.log(`Approved as ${approved.instanceId} (workspace ${approved.workspaceId}).`);
    }

    if (!serverUrl) {
      // Server URL (flag, else prompt; show the env default only when set).
      if (options.url !== undefined) {
        const normalized = normalizeServerUrl(options.url);
        if (!normalized) {
          throw new Error(
            `Invalid --url ${JSON.stringify(options.url)}: expected a URL starting with ws:// or wss://.`,
          );
        }
        serverUrl = normalized;
      } else {
        for (;;) {
          const prompt = DEFAULT_SERVER_URL
            ? `Server URL [${DEFAULT_SERVER_URL}]: `
            : 'Server URL (e.g. wss://coordinate.example.com/link): ';
          const raw = await ask(prompt);
          const candidate = raw.trim() || DEFAULT_SERVER_URL;
          const normalized = candidate ? normalizeServerUrl(candidate) : null;
          if (normalized) {
            serverUrl = normalized;
            break;
          }
          console.error('Server URL must start with ws:// or wss:// — try again.');
        }
      }
    }

    if (!secret) {
      // Peer secret (flag, else prompt). Never printed anywhere.
      if (options.secret !== undefined) {
        const trimmedSecret = options.secret.trim();
        if (!trimmedSecret) {
          throw new Error('Invalid --secret: expected a non-empty peer secret.');
        }
        secret = trimmedSecret;
      } else {
        for (;;) {
          const raw = await ask(
            'Peer secret from your admin (required; stored only in client.env, never printed): ',
          );
          const trimmedSecret = raw.trim();
          if (trimmedSecret) {
            secret = trimmedSecret;
            break;
          }
          console.error('Peer secret must not be empty — try again.');
        }
      }
    }

    // Local MCP/GUI port: never prompt for it. Normal users should never
    // have to choose a port — default to 4321 silently; power users can
    // still pass --port (or BOARD_CLIENT_PORT in the env file). If 4321 is
    // busy, the daemon bind error will tell them to re-run with --port.
    if (options.port !== undefined) {
      const normalized = normalizePort(options.port);
      if (normalized === null) {
        throw new Error(
          `Invalid --port ${JSON.stringify(options.port)}: expected an integer 1-65535.`,
        );
      }
      port = normalized;
    } else {
      port = DEFAULT_PORT;
    }

    if (options.project !== undefined && !projectId) {
      throw new Error('Invalid --project: expected a non-empty project id.');
    }
  } finally {
    rl?.close();
  }

  // Write ~/.config/t3-board/client.env (mode 600, dir 700), merging over
  // any existing file: only url/secret/port/project are setup-owned, so
  // user keys (BOARD_WAKE_CMD, BOARD_NOTIFY, …) survive a re-run.
  const { backup } = writeClientEnvFile(envFile, { serverUrl, peerSecret: secret, port, projectId });
  if (backup) {
    console.log(`Backed up the existing config to ${backup}`);
  }
  console.log(`Wrote ${envFile} (mode 600). The secret is stored there only — never printed.`);

  // Stable runtime: never point the service/hooks into an npx cache or
  // global prefix; copy installed packages to ~/.local/share/coordinate.
  const runtime = ensureStableRuntime({ pkgRoot, home });
  const clientEntry = runtime.entry;
  const hookScript = runtime.hookScript;
  const workingDir = runtime.installed ? runtime.root : repoRoot;
  if (runtime.copied) {
    console.log(`Installed stable runtime copy at ${runtime.root} (service and hooks will point there).`);
  }
  const manualStart = manualStartCommand(envFile, nodeBin, clientEntry);

  // Install + start the OS service (unless skipped). `serviceReady` records
  // that we asked the OS to run *this* copy, so a daemon on the port that
  // belongs to something else is reported as a failure, not a success.
  let serviceReady = false;
  // Install + start the OS service (unless skipped).
  if (options.noService) {
    console.log('--no-service: skipping OS service installation.');
    console.log(`Start the client manually with: ${manualStart}`);
  } else if (process.platform === 'darwin') {
    try {
      await installLaunchdService({ nodeBin, clientEntry, workingDir, envFile });
      serviceReady = true;
    } catch (error) {
      console.log(
        `Warning: could not install the launchd agent (${error instanceof Error ? error.message : String(error)}).`,
      );
      console.log(`Start the client manually with: ${manualStart}`);
      console.log(`Logs: ${logHint(envFile)}`);
    }
  } else if (process.platform === 'linux') {
    try {
      await installSystemdService({ nodeBin, clientEntry, workingDir, envFile });
      serviceReady = true;
    } catch (error) {
      console.log(
        `Warning: could not install the systemd user unit (${error instanceof Error ? error.message : String(error)}).`,
      );
      console.log(`Start the client manually with: ${manualStart}`);
      console.log(`Logs: ${logHint(envFile)}`);
    }
  } else if (process.platform === 'win32') {
    try {
      await installWindowsService({
        nodeBin,
        clientEntry,
        workingDir,
        envFile,
      });
      serviceReady = true;
    } catch (error) {
      console.log(
        `Warning: could not register the Windows logon task (${error instanceof Error ? error.message : String(error)}).`,
      );
      console.log(`Start the client manually with:\n  ${manualStart}`);
      console.log(`Logs: ${logHint(envFile)}`);
    }
  } else {
    console.log(`No OS service installer for platform ${process.platform}.`);
    console.log('Start the client manually with:');
    console.log(`  ${manualStart}`);
  }

  // Poll until the daemon reports reachable + connected (up to 10s).
  console.log(
    `Waiting up to ${POLL_TIMEOUT_MS / 1000}s for the client daemon at http://127.0.0.1:${port}/api/state ...`,
  );
  const result = await pollState(port);
  const wrongInstance =
    serviceReady &&
    !!expectedInstanceId &&
    !!result.instanceId &&
    result.instanceId !== expectedInstanceId;
  // Only wire agents once this machine's own client is answering: pointing a
  // harness at a port that belongs to something else rewrites configs for a
  // client the person cannot reach.
  let verified = false;
  if (wrongInstance) {
    // Another Coordinate client answered on this port. Nothing here started,
    // and saying "done" would be a lie: exit nonzero so installers can stop.
    console.log('');
    console.log('Could not start Coordinate on this machine.');
    console.log(
      `Another Coordinate client (${result.instanceId}) is already using port ${port}.`,
    );
    console.log('It is still running and was left untouched.');
    console.log(
      'To switch this computer to this install, stop the old copy first, then run this again.',
    );
    console.log(`To run both, give this one its own port: --port ${port + 1}`);
    process.exitCode = 1;
  } else if (result.connected && result.instanceId) {
    console.log(`Connected as ${result.instanceId}.`);
    verified = true;
  } else if (result.connected) {
    console.log('Client daemon connected.');
    verified = true;
  } else if (result.reachable) {
    console.log(
      `Client daemon is reachable at http://127.0.0.1:${port}/ but not connected yet. Check the logs (${logHint(envFile)}).`,
    );
    if (serviceReady) process.exitCode = 1;
  } else {
    console.log(
      `Client daemon not reachable yet at http://127.0.0.1:${port}/. Check the logs (${logHint(envFile)}) and that the service is running.`,
    );
    if (serviceReady) process.exitCode = 1;
  }

  const mcpUrl = `http://127.0.0.1:${port}/mcp`;
  console.log('');
  if (options.noWire) {
    console.log('--no-wire: skipping automatic MCP registration.');
    console.log(`  Claude Code: claude mcp add --transport http --scope user t3-board ${mcpUrl}`);
    console.log(`  Codex:       codex mcp add t3-board --url ${mcpUrl}`);
  } else if (!verified) {
    console.log('Skipping agent setup: the client is not running on this machine yet.');
    console.log('Once it is running, run "coordinate setup" again to finish agent setup.');
  } else {
    await wireHarnesses({
      mcpUrl,
      port,
      hookScript,
      nodeBin: stableNodeBin(),
      home: homedir(),
      noHooks: options.noHooks,
      trustCodexHooks: options.trustCodexHooks,
      // Interactive consent for trusting Codex hooks via its app-server;
      // the prompt is only offered on a TTY (the flag covers automation).
      promptTrustCodexHooks: process.stdin.isTTY
        ? async () => {
            const promptRl = createInterface({ input: process.stdin, output: process.stdout });
            try {
              const answer = await promptRl.question("Trust Coordinate's Codex hooks? [Y/n] ");
              return isTrustAnswer(answer);
            } catch {
              return false;
            } finally {
              promptRl.close();
            }
          }
        : undefined,
      run: runCapture,
      log: (line) => console.log(line),
    });
  }
  console.log('');
  console.log(`  T3 Code MCP URL (streamable HTTP, name "t3-board"): ${mcpUrl}`);
  console.log(
    `  Claude Code real-time hooks (no board_wait needed) and auto-wake presets: http://127.0.0.1:${port}/ → Agent Setup / Settings`,
  );
  console.log('');

  // Open the Control Center only when this machine's client is the one
  // answering; otherwise the window would show someone else's install.
  if (!options.noOpen && (verified || (result.reachable && !wrongInstance))) {
    openBrowser(`http://127.0.0.1:${port}/`);
  }
}

main().catch((error: unknown) => {
  console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
