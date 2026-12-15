import { afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { mergeClientEnv, writeClientEnvFile } from '../dist/cli/env-file.js';

const OWNED = { serverUrl: 'wss://relay.example.com/link', peerSecret: 'new-secret', port: 4321 };

describe('mergeClientEnv', () => {
  test('fresh file gets the canonical owned lines', () => {
    const text = mergeClientEnv(undefined, { ...OWNED, projectId: 'acme/app' });
    assert.equal(
      text,
      [
        '# Coordinate client — written by setup. Mode 600. Do not commit.',
        'BOARD_SERVER_URL=wss://relay.example.com/link',
        'BOARD_PEER_SECRET=new-secret',
        'BOARD_CLIENT_PORT=4321',
        'BOARD_PROJECT_ID=acme/app',
        '',
      ].join('\n'),
    );
  });

  test('keeps user keys verbatim and updates owned keys in place', () => {
    const existing = [
      '# mine',
      'BOARD_SERVER_URL=wss://old.example.com/link',
      "BOARD_WAKE_CMD='claude -p --continue \"$BOARD_PROMPT\" # wake'",
      'BOARD_NOTIFY=1',
      'BOARD_MUTED_PEERS=inst_a,Bob',
      'BOARD_WAKE_MAX_PER_HOUR=3',
      'BOARD_PEER_SECRET=old-secret',
      'SOME_FUTURE_KEY=hello',
      'BOARD_CLIENT_PORT=9999',
      '',
    ].join('\n');
    const merged = mergeClientEnv(existing, OWNED);
    assert.ok(merged.startsWith('# mine\nBOARD_SERVER_URL=wss://relay.example.com/link\n'));
    assert.ok(merged.includes("BOARD_WAKE_CMD='claude -p --continue \"$BOARD_PROMPT\" # wake'\n"));
    assert.ok(merged.includes('BOARD_NOTIFY=1\n'));
    assert.ok(merged.includes('BOARD_MUTED_PEERS=inst_a,Bob\n'));
    assert.ok(merged.includes('BOARD_WAKE_MAX_PER_HOUR=3\n'));
    assert.ok(merged.includes('SOME_FUTURE_KEY=hello\n'));
    assert.ok(merged.includes('BOARD_PEER_SECRET=new-secret\n'));
    assert.ok(merged.includes('BOARD_CLIENT_PORT=4321\n'));
    assert.ok(!merged.includes('old-secret'));
    assert.ok(!merged.includes('9999'));
    assert.ok(merged.endsWith('\n') && !merged.endsWith('\n\n'));
  });

  test('project: updated when given, kept when omitted, appended when new', () => {
    const existing = 'BOARD_PROJECT_ID=old/proj\nBOARD_SERVER_URL=wss://old/link\n';
    assert.ok(mergeClientEnv(existing, OWNED).includes('BOARD_PROJECT_ID=old/proj\n'));
    assert.ok(
      mergeClientEnv(existing, { ...OWNED, projectId: 'new/proj' }).includes('BOARD_PROJECT_ID=new/proj\n'),
    );
    const appended = mergeClientEnv('BOARD_SERVER_URL=wss://old/link\n', { ...OWNED, projectId: 'p/q' });
    assert.ok(appended.endsWith('BOARD_PROJECT_ID=p/q\n'));
    // Omitted and absent: no project line appears.
    assert.ok(!mergeClientEnv('BOARD_SERVER_URL=wss://old/link\n', OWNED).includes('BOARD_PROJECT_ID'));
  });

  test('duplicate owned keys collapse to the first position', () => {
    const existing = 'BOARD_CLIENT_PORT=1\nBOARD_NOTIFY=1\nBOARD_CLIENT_PORT=2\n';
    const merged = mergeClientEnv(existing, OWNED);
    assert.equal(merged.split('\n').filter((l) => l.startsWith('BOARD_CLIENT_PORT=')).length, 1);
    assert.ok(merged.startsWith('BOARD_CLIENT_PORT=4321\nBOARD_NOTIFY=1\n'));
  });

  test('idempotent: merging the merged output changes nothing', () => {
    const existing = 'BOARD_WAKE_CMD=echo hi\nBOARD_PEER_SECRET=x\n# tail comment\n';
    const once = mergeClientEnv(existing, { ...OWNED, projectId: 'p/q' });
    assert.equal(mergeClientEnv(once, { ...OWNED, projectId: 'p/q' }), once);
  });
});

describe('writeClientEnvFile', () => {
  let dir;
  let envFile;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'client-env-'));
    envFile = join(dir, '.config', 't3-board', 'client.env');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test('fresh write: mode 600, no backup', () => {
    const { backup } = writeClientEnvFile(envFile, OWNED);
    assert.equal(backup, undefined);
    assert.equal(statSync(envFile).mode & 0o777, 0o600);
    assert.ok(readFileSync(envFile, 'utf8').includes('BOARD_PEER_SECRET=new-secret\n'));
  });

  test('re-run preserves user settings and backs up only on change', () => {
    writeClientEnvFile(envFile, OWNED);
    const withWake = `${readFileSync(envFile, 'utf8')}BOARD_WAKE_CMD=echo woke\nBOARD_NOTIFY=1\n`;
    writeFileSync(envFile, withWake);

    const { backup } = writeClientEnvFile(envFile, { ...OWNED, port: 4777 });
    assert.ok(backup && existsSync(backup), 'backup written');
    assert.equal(readFileSync(backup, 'utf8'), withWake);
    const text = readFileSync(envFile, 'utf8');
    assert.ok(text.includes('BOARD_CLIENT_PORT=4777\n'));
    assert.ok(text.includes('BOARD_WAKE_CMD=echo woke\n'));
    assert.ok(text.includes('BOARD_NOTIFY=1\n'));

    const backupsBefore = readdirSync(join(dir, '.config', 't3-board')).filter((f) => f.includes('.bak-'));
    const again = writeClientEnvFile(envFile, { ...OWNED, port: 4777 });
    assert.equal(again.backup, undefined, 'no change → no new backup');
    assert.equal(
      readdirSync(join(dir, '.config', 't3-board')).filter((f) => f.includes('.bak-')).length,
      backupsBefore.length,
    );
  });
});
