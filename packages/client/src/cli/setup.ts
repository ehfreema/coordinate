import { spawn } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { get as httpGet } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface, type Interface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

/**
 * Coordinate client setup wizard.
 *
 * Self-contained on purpose: it writes ~/.config/t3-board/client.env
 * directly with node:fs (it does NOT import saveClientEnv from ../config.js),
 * so this file builds and runs independently of the daemon's config module.
 *
 * It prompts for any missing required value, writes the env file (mode
 * 600), installs a launchd (macOS) or systemd --user (Linux) service that
 * runs the client daemon, polls the daemon's /api/state endpoint until it
 * reports connected, and prints how to connect an agent harness.
 *
 * The peer secret is never printed: it is only written to client.env.
 */

const DEFAULT_SERVER_URL = process.env.BOARD_SERVER_URL?.trim() || '';
const DEFAULT_PORT = 4321;
const POLL_TIMEOUT_MS = 10_000;
const POLL_INTERVAL_MS = 500;
const POLL_REQUEST_TIMEOUT_MS = 1_500;

interface SetupOptions {
  url?: string;
  secret?: string;
  port?: string;
  project?: string;
  noService: boolean;
  noOpen: boolean;
  noWire: boolean;
  help: boolean;
}

const HELP_TEXT = [
  'Coordinate client setup',
  '',
  'Installs the local client daemon: writes ~/.config/t3-board/client.env',
  '(mode 600), installs a launchd (macOS) / systemd user (Linux) service,',
  'waits for the daemon to connect, and registers the MCP server in any',
  'detected Claude Code / Codex install.',
  '',
  'Usage:',
  '  node packages/client/dist/cli/setup.js [options]',
  '  ./scripts/install-client.sh [options]',
  '  npm run setup:client -- [options]',
  '',
  'Options:',
  `  --url <wss://...>   Server URL (e.g. wss://coordinate.example.com/link${DEFAULT_SERVER_URL ? `, default: ${DEFAULT_SERVER_URL}` : ''})`,
  '  --secret <secret>   Peer secret issued by the admin (prompted if omitted; never printed)',
  '  --port <4321>       Local MCP/GUI port (default: 4321, 1-65535)',
  '  --project <id>      Optional BOARD_PROJECT_ID override (auto-detected if omitted)',
  '  --no-service        Only write client.env; do not install/start the OS service',
  '  --no-open           Do not open the Web GUI in the default browser',
  '  --no-wire           Do not auto-register the MCP server in Claude Code / Codex',
  '  --help, -h          Show this help and exit',
  '',
  'Missing values are prompted on the terminal. The secret is stored only in',
  '~/.config/t3-board/client.env (mode 600) and is never echoed back.',
].join('\n');

function parseArgs(argv: string[]): SetupOptions {
  const options: SetupOptions = { noService: false, noOpen: false, noWire: false, help: false };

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

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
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

/**
 * Best-effort: register the MCP server in any installed Claude Code / Codex.
 * Never throws and never affects the setup exit code.
 */
async function autoWireHarnesses(mcpUrl: string): Promise<void> {
  const targets = [
    { name: 'Claude Code', bin: 'claude', add: ['mcp', 'add', '--transport', 'http', '--scope', 'user', 't3-board', mcpUrl] },
    { name: 'Codex', bin: 'codex', add: ['mcp', 'add', 't3-board', '--url', mcpUrl] },
  ];

  for (const target of targets) {
    const manual = `${target.bin} ${target.add.join(' ')}`;
    try {
      const probe = await runCapture(target.bin, ['--version'], WIRE_TIMEOUT_MS);
      if (probe.status === 'missing') continue;
      if (probe.status === 'failed') {
        console.log(`  ! ${target.name}: could not run "${target.bin} --version". Register manually: ${manual}`);
        continue;
      }
      const added = await runCapture(target.bin, target.add, WIRE_TIMEOUT_MS);
      if (added.status === 'ok' || /already (exists|registered|configured)/i.test(added.output)) {
        console.log(`  ✓ Registered MCP server "t3-board" in ${target.name}`);
      } else {
        console.log(`  ! Could not register in ${target.name}. Run manually: ${manual}`);
      }
    } catch {
      console.log(`  ! Could not register in ${target.name}. Run manually: ${manual}`);
    }
  }
}

function openBrowser(url: string): void {
  let command: string;
  if (process.platform === 'darwin') {
    command = 'open';
  } else if (process.platform === 'linux') {
    command = 'xdg-open';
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

function logHint(envFile: string): string {
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Logs', 't3-board', 'bridge-client.stderr.log');
  }
  if (process.platform === 'linux') {
    return 'journalctl --user -u t3-bridge-client -f';
  }
  return `the terminal where you started it (BOARD_ENV_FILE=${envFile})`;
}

function manualStartCommand(envFile: string): string {
  return `BOARD_ENV_FILE=${envFile} node packages/client/dist/index.js`;
}

async function installLaunchdService(args: {
  nodeBin: string;
  clientEntry: string;
  repoRoot: string;
  envFile: string;
}): Promise<void> {
  const home = homedir();
  const launchAgentsDir = join(home, 'Library', 'LaunchAgents');
  const logDir = join(home, 'Library', 'Logs', 't3-board');
  mkdirSync(launchAgentsDir, { recursive: true });
  mkdirSync(logDir, { recursive: true });

  const plistPath = join(launchAgentsDir, 'com.t3.bridge-client.plist');
  const stdoutLog = join(logDir, 'bridge-client.stdout.log');
  const stderrLog = join(logDir, 'bridge-client.stderr.log');
  const pathValue = `${dirname(args.nodeBin)}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`;

  const plist = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '\t<key>Label</key>',
    '\t<string>com.t3.bridge-client</string>',
    '',
    '\t<key>ProgramArguments</key>',
    '\t<array>',
    `\t\t<string>${escapeXml(args.nodeBin)}</string>`,
    `\t\t<string>${escapeXml(args.clientEntry)}</string>`,
    '\t</array>',
    '',
    '\t<key>WorkingDirectory</key>',
    `\t<string>${escapeXml(args.repoRoot)}</string>`,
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

  writeFileSync(plistPath, plist, { encoding: 'utf8' });
  console.log(`Wrote launchd agent: ${plistPath}`);

  const getuid = (process as { getuid?: () => number }).getuid;
  const uid = getuid ? getuid.call(process) : 0;

  const target = `gui/${uid}/com.t3.bridge-client`;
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
  console.log('Started com.t3.bridge-client via launchd (bootstrap).');
}

async function installSystemdService(args: {
  nodeBin: string;
  clientEntry: string;
  repoRoot: string;
  envFile: string;
}): Promise<void> {
  const unitDir = join(homedir(), '.config', 'systemd', 'user');
  mkdirSync(unitDir, { recursive: true });
  const unitPath = join(unitDir, 't3-bridge-client.service');

  const unit = [
    '[Unit]',
    'Description=Coordinate client (local MCP bridge)',
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `WorkingDirectory=${args.repoRoot}`,
    `EnvironmentFile=${args.envFile}`,
    `ExecStart=${args.nodeBin} ${args.clientEntry}`,
    'Restart=on-failure',
    'RestartSec=5',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');

  writeFileSync(unitPath, unit, { encoding: 'utf8' });
  console.log(`Wrote systemd user unit: ${unitPath}`);

  await runCommand('systemctl', ['--user', 'daemon-reload']);
  await runCommand('systemctl', ['--user', 'enable', '--now', 't3-bridge-client']);
  console.log('Started t3-bridge-client via systemd (--user enable --now).');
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

  // This file compiles to packages/client/dist/cli/setup.js, so the repo
  // root is four directories up from here.
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
  const clientEntry = join(repoRoot, 'packages/client/dist/index.js');
  const nodeBin = process.execPath;

  console.log('Coordinate client setup');

  let serverUrl = '';
  let secret = '';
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

    // Local MCP/GUI port (flag, else prompt with the default).
    if (options.port !== undefined) {
      const normalized = normalizePort(options.port);
      if (normalized === null) {
        throw new Error(
          `Invalid --port ${JSON.stringify(options.port)}: expected an integer 1-65535.`,
        );
      }
      port = normalized;
    } else if (rl) {
      for (;;) {
        const raw = await ask(`Local MCP/GUI port [${DEFAULT_PORT}]: `);
        const normalized = normalizePort(raw.trim() || String(DEFAULT_PORT));
        if (normalized !== null) {
          port = normalized;
          break;
        }
        console.error('Port must be an integer between 1 and 65535 — try again.');
      }
    }

    if (options.project !== undefined && !projectId) {
      throw new Error('Invalid --project: expected a non-empty project id.');
    }
  } finally {
    rl?.close();
  }

  // Write ~/.config/t3-board/client.env directly (mode 600, dir 700).
  mkdirSync(envDir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(envDir, 0o700);
  } catch {
    // Directory may pre-exist with different ownership; the file below is
    // still written 600.
  }
  const envLines = [
    '# Coordinate client — written by setup. Mode 600. Do not commit.',
    `BOARD_SERVER_URL=${serverUrl}`,
    `BOARD_PEER_SECRET=${secret}`,
    `BOARD_CLIENT_PORT=${port}`,
  ];
  if (projectId) {
    envLines.push(`BOARD_PROJECT_ID=${projectId}`);
  }
  const nextEnv = `${envLines.join('\n')}\n`;
  if (existsSync(envFile)) {
    try {
      if (readFileSync(envFile, 'utf8') !== nextEnv) {
        const backup = `${envFile}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
        copyFileSync(envFile, backup);
        chmodSync(backup, 0o600);
        console.log(`Backed up the existing config to ${backup}`);
      }
    } catch {
      // Best effort: never block setup on the backup.
    }
  }
  writeFileSync(envFile, nextEnv, { encoding: 'utf8', mode: 0o600 });
  chmodSync(envFile, 0o600);
  console.log(`Wrote ${envFile} (mode 600). The secret is stored there only — never printed.`);

  // Install + start the OS service (unless skipped).
  if (options.noService) {
    console.log('--no-service: skipping OS service installation.');
    console.log(`Start the client manually with: ${manualStartCommand(envFile)}`);
  } else if (process.platform === 'darwin') {
    try {
      await installLaunchdService({ nodeBin, clientEntry, repoRoot, envFile });
    } catch (error) {
      console.log(
        `Warning: could not install the launchd agent (${error instanceof Error ? error.message : String(error)}).`,
      );
      console.log(`Start the client manually with: ${manualStartCommand(envFile)}`);
      console.log(`Logs: ${logHint(envFile)}`);
    }
  } else if (process.platform === 'linux') {
    try {
      await installSystemdService({ nodeBin, clientEntry, repoRoot, envFile });
    } catch (error) {
      console.log(
        `Warning: could not install the systemd user unit (${error instanceof Error ? error.message : String(error)}).`,
      );
      console.log(`Start the client manually with: ${manualStartCommand(envFile)}`);
      console.log(`Logs: ${logHint(envFile)}`);
    }
  } else {
    console.log(`No OS service installer for platform ${process.platform}.`);
    console.log('Start the client manually with:');
    console.log(`  ${manualStartCommand(envFile)}`);
  }

  // Poll until the daemon reports reachable + connected (up to 10s).
  console.log(
    `Waiting up to ${POLL_TIMEOUT_MS / 1000}s for the client daemon at http://127.0.0.1:${port}/api/state ...`,
  );
  const result = await pollState(port);
  if (result.connected && result.instanceId) {
    console.log(`Connected as ${result.instanceId}.`);
  } else if (result.connected) {
    console.log('Client daemon connected.');
  } else if (result.reachable) {
    console.log(
      `Client daemon is reachable at http://127.0.0.1:${port}/ but not connected yet. Check the logs (${logHint(envFile)}).`,
    );
  } else {
    console.log(
      `Client daemon not reachable yet at http://127.0.0.1:${port}/. Check the logs (${logHint(envFile)}) and that the service is running.`,
    );
  }

  const mcpUrl = `http://127.0.0.1:${port}/mcp`;
  console.log('');
  if (options.noWire) {
    console.log('--no-wire: skipping automatic MCP registration.');
    console.log(`  Claude Code: claude mcp add --transport http --scope user t3-board ${mcpUrl}`);
    console.log(`  Codex:       codex mcp add t3-board --url ${mcpUrl}`);
  } else {
    await autoWireHarnesses(mcpUrl);
  }
  console.log('');
  console.log(`  T3 Code MCP URL (streamable HTTP, name "t3-board"): ${mcpUrl}`);
  console.log(
    `  Claude Code real-time hooks (no board_wait needed) and auto-wake presets: http://127.0.0.1:${port}/ → Agent Setup / Settings`,
  );
  console.log('');

  if (!options.noOpen) {
    openBrowser(`http://127.0.0.1:${port}/`);
  }
}

main().catch((error: unknown) => {
  console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
