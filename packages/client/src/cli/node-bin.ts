import { realpathSync } from 'node:fs';

const STABLE = ['/opt/homebrew/bin/node', '/usr/local/bin/node'];

/** Homebrew runs node from a version-specific Cellar path that breaks on upgrade; prefer the stable symlink to the same binary. */
export function stableNodeBin(execPath = process.execPath, candidates = STABLE): string {
  if (!execPath.includes('/Cellar/')) return execPath;
  let real: string;
  try {
    real = realpathSync(execPath);
  } catch {
    return execPath;
  }
  for (const candidate of candidates) {
    try {
      if (realpathSync(candidate) === real) return candidate;
    } catch {
      // Not installed here.
    }
  }
  return execPath;
}
