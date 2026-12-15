import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { stableNodeBin } from '../dist/cli/node-bin.js';
import { formatPushPrompt, isWoken, markWoken } from '../dist/adapters/wake.js';

test('stableNodeBin swaps a Cellar path for the stable symlink', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nodebin-'));
  const cellar = join(dir, 'Cellar/node/1.0/bin');
  mkdirSync(cellar, { recursive: true });
  const real = join(cellar, 'node');
  writeFileSync(real, '');
  const link = join(dir, 'bin-node');
  symlinkSync(real, link);
  assert.equal(stableNodeBin(real, [join(dir, 'missing'), link]), link);
  assert.equal(stableNodeBin(real, [join(dir, 'missing')]), real);
  assert.equal(stableNodeBin('/usr/bin/node', [link]), '/usr/bin/node');
});

test('woken message ids are remembered, then expire', () => {
  const t = 1_000_000;
  markWoken('m1', t);
  assert.equal(isWoken('m1', t + 1000), true);
  assert.equal(isWoken('m2', t + 1000), false);
  assert.equal(isWoken('m1', t + 11 * 60_000), false);
});

test('push prompt omits an unknown project line', () => {
  const text = formatPushPrompt({ type: 'push', event: 'message', payload: { id: 'm', threadId: 't', body: 'hi' } });
  assert.ok(!text.includes('Project:'));
  const withProject = formatPushPrompt({ type: 'push', event: 'message', payload: { id: 'm', threadId: 't', projectId: 'p', body: 'hi' } });
  assert.ok(withProject.includes('- Project: p'));
});
