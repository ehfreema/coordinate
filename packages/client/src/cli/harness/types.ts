/** Result of running an external command quietly. */
export interface RunResult {
  status: 'missing' | 'ok' | 'failed';
  output: string;
}

/** Everything an adapter needs to wire one coding-agent harness to the local Coordinate client. */
export interface WireContext {
  /** Streamable HTTP MCP endpoint of the local client daemon, e.g. http://127.0.0.1:4321/mcp */
  mcpUrl: string;
  /** Local client daemon port. */
  port: number;
  /** Absolute path of the compiled hook helper (packages/client/dist/cli/hook.js). */
  hookScript: string;
  /** Absolute path of the node binary running setup. */
  nodeBin: string;
  /** User's home directory (overridable so tests never touch the real one). */
  home: string;
  /** --no-hooks: register MCP only; do not touch harness config for real-time hooks/plugins. */
  noHooks: boolean;
  /** --trust-codex-hooks: non-interactive consent to trust Coordinate's Codex hooks via the app-server. */
  trustCodexHooks?: boolean;
  /** Interactive consent prompt for trusting Codex hooks; absent = no TTY, print the /hooks instruction. */
  promptTrustCodexHooks?: () => Promise<boolean>;
  /** Full argv spawning the Codex app-server (default: codex app-server). Injectable for tests. */
  codexAppServerCommand?: readonly string[];
  /** Overall timeout for the Codex trust conversation in ms (default 10s). */
  codexTrustTimeoutMs?: number;
  /** Run a command quietly with a timeout; never rejects. */
  run(command: string, args: string[], timeoutMs: number): Promise<RunResult>;
  /** Print one indented status line ("  ✓ ...", "  ! ..."). */
  log(line: string): void;
}

/**
 * One adapter per harness. `wire` must be idempotent, must never throw, must never print a secret,
 * must back up any user config file it modifies (timestamped `.bak-…` copy) and merge rather than
 * overwrite. It silently returns when the harness is not installed.
 */
export interface HarnessAdapter {
  id: string;
  name: string;
  wire(ctx: WireContext): Promise<void>;
}
