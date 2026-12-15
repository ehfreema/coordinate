#!/usr/bin/env node
// Build @t3-board/shared and this package, then stage shared at
// node_modules/@t3-board/shared so npm bundles it into the tarball
// (bundleDependencies). In the workspace layout shared is hoisted+symlinked
// at the repo root, where npm's bundler cannot find it, hence the copy.
// node_modules/ is gitignored; this only affects packing.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const clientDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const sharedDir = join(clientDir, '..', 'shared');

for (const dir of [sharedDir, clientDir]) {
  const result = spawnSync('npm', ['run', 'build'], { cwd: dir, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const staged = join(clientDir, 'node_modules', '@t3-board', 'shared');
rmSync(staged, { recursive: true, force: true });
mkdirSync(staged, { recursive: true });
cpSync(join(sharedDir, 'dist'), join(staged, 'dist'), { recursive: true });
cpSync(join(sharedDir, 'package.json'), join(staged, 'package.json'));
