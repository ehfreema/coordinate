import { execFile } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export type ProjectIdSource = 't3bridge' | 'git-remote' | 'directory' | 'override';

export interface ProjectIdentity {
  projectId: string;
  source: ProjectIdSource;
  workspacePath: string;
  branch?: string;
  headCommit?: string;
}

export interface DetectProjectOptions {
  cwd?: string;
  override?: string;
}

const PROJECT_ID_LINE = /^\s*project_id\s*=\s*"([^"]*)"\s*$/m;

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function readProjectId(file: string): string | undefined {
  try {
    const match = PROJECT_ID_LINE.exec(readFileSync(file, 'utf8'));
    const value = match?.[1]?.trim();
    return value ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Walk up from `start` looking for a `.t3bridge` file with a project_id line. */
function findT3bridgeProjectId(start: string): string | undefined {
  let dir = resolve(start);
  for (;;) {
    const candidate = join(dir, '.t3bridge');
    if (isFile(candidate)) {
      const projectId = readProjectId(candidate);
      if (projectId) return projectId;
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * Normalize a git remote URL to `owner/repo`.
 * Handles https/ssh URLs, scp-like `git@host:owner/repo.git`, and local paths.
 */
export function normalizeGitRemote(remote: string): string | undefined {
  const trimmed = remote.trim().replace(/\/+$/, '').replace(/\.git$/, '');
  if (!trimmed) return undefined;

  let path = trimmed;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      path = new URL(trimmed).pathname;
    } catch {
      return undefined;
    }
  } else if (!/^[a-zA-Z]:[\\/]/.test(trimmed) && /^[^/]+:/.test(trimmed)) {
    // scp-like syntax: [user@]host:owner/repo
    path = trimmed.slice(trimmed.indexOf(':') + 1);
  }

  const parts = path.split(/[\\/]/).filter(Boolean);
  if (parts.length === 0) return undefined;
  return parts.slice(-2).join('/');
}

async function git(args: string[], cwd: string): Promise<string | undefined> {
  try {
    const { stdout } = await exec('git', args, { cwd, timeout: 5_000 });
    const value = String(stdout).trim();
    return value ? value : undefined;
  } catch {
    return undefined;
  }
}

export async function detectProject(options: DetectProjectOptions = {}): Promise<ProjectIdentity> {
  const cwd = resolve(options.cwd ?? process.cwd());

  const [branch, headCommit] = await Promise.all([
    git(['rev-parse', '--abbrev-ref', 'HEAD'], cwd),
    git(['rev-parse', 'HEAD'], cwd),
  ]);

  let projectId: string | undefined;
  let source: ProjectIdSource = 'directory';

  if (options.override) {
    projectId = options.override;
    source = 'override';
  } else {
    projectId = findT3bridgeProjectId(cwd);
    if (projectId) {
      source = 't3bridge';
    } else {
      const remote = await git(['remote', 'get-url', 'origin'], cwd);
      const normalized = remote ? normalizeGitRemote(remote) : undefined;
      if (normalized) {
        projectId = normalized;
        source = 'git-remote';
      }
    }
  }

  if (!projectId) {
    projectId = basename(cwd) || 'unknown';
    source = 'directory';
  }

  return { projectId, source, workspacePath: cwd, branch, headCommit };
}
