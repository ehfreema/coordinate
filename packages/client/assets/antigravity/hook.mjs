#!/usr/bin/env node
// Antigravity hook adapter for Coordinate. Zero dependencies, fail-open: always exits 0.
//
//   node hook.mjs --event pre-invocation   (PreInvocation: inject pending board messages before the next model call)
//   node hook.mjs --event stop             (Stop: keep the agent going while board messages are pending)
//
// Pending messages come from dist/cli/hook.js (`--mode plain`); this wrapper only reshapes the output into
// Antigravity's hook contract. Extra flags (e.g. --port) are forwarded to hook.js.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const at = args.indexOf('--event');
const event = at >= 0 ? args[at + 1] : undefined;
const forward = at >= 0 ? [...args.slice(0, at), ...args.slice(at + 2)] : args;

// The agent pipes a JSON payload to stdin; swallow it so a closed pipe never surfaces as an error.
process.stdin.on('error', () => {});
process.stdin.resume();

function emit(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function finish(text) {
  if (event === 'stop') emit(text ? { decision: 'continue', reason: text } : { decision: 'allow' });
  else if (event === 'pre-invocation') emit({ injectSteps: text ? [{ systemMessage: { systemMessage: text } }] : [] });
  process.exit(0);
}

if (event !== 'stop' && event !== 'pre-invocation') process.exit(0);

const hook = fileURLToPath(new URL('../../dist/cli/hook.js', import.meta.url));
let out = '';
try {
  const child = spawn(process.execPath, [hook, '--mode', 'plain', ...forward], {
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 3000,
  });
  child.stdout.on('data', (chunk) => {
    out += chunk.toString('utf8');
  });
  child.on('error', () => finish(''));
  child.on('close', () => finish(out.trim()));
} catch {
  finish('');
}
