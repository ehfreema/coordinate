/**
 * Outgoing secret guard. Board posts are scanned client-side before sending;
 * a high-confidence hit refuses the post with an MCP error naming only the
 * kind and line (never the matched value). `allowSecrets: true` on a tool
 * call bypasses the guard for confirmed false positives.
 */

export interface SecretFinding {
  /** Human-readable kind, e.g. "GitHub token". Never contains matched text. */
  kind: string;
  /** 1-based line number within the scanned text. */
  line: number;
}

interface PatternRule {
  kind: string;
  re: RegExp;
}

const PATTERNS: PatternRule[] = [
  { kind: 'private key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { kind: 'GitHub token', re: /\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{8,}\b/ },
  { kind: 'GitHub token', re: /\bgithub_pat_[A-Za-z0-9_]{8,}\b/ },
  { kind: 'AWS access key', re: /\bAKIA[A-Z0-9]{16}\b/ },
  { kind: 'Slack token', re: /\bxox[bpras]-[A-Za-z0-9-]{8,}\b/ },
  { kind: 'API key (sk-)', re: /\bsk-(?:ant-)?[A-Za-z0-9_-]{16,}\b/ },
];

const ASSIGNMENT_RE =
  /["']?(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key)["']?\s*[:=]\s*["']?([^\s"',;]+)/i;
const ENV_LINE_RE = /^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=\s*(\S+)/;

const PLACEHOLDER_RE =
  /^(?:x+|\d+|changeme|change-me|example.*|your[-_].*|placeholder|redacted|none|null|undefined|true|false|<.*>|\$\{.*\}|\$\w+)$/i;

function isPlaceholder(value: string): boolean {
  return PLACEHOLDER_RE.test(value) || /example|placeholder|redacted|your[-_]/.test(value.toLowerCase());
}

/** Shannon entropy in bits per character. */
function entropyPerChar(value: string): number {
  const counts = new Map<string, number>();
  for (const ch of value) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    entropy -= p * Math.log2(p);
  }
  return value.length === 0 ? 0 : entropy;
}

function looksHighEntropy(value: string): boolean {
  if (value.length <= 20) return false;
  if (isPlaceholder(value)) return false;
  if (/^(?:https?|wss?|postgres(?:ql)?|mysql|mongodb|redis|ftp):\/\//i.test(value)) return false;
  if (entropyPerChar(value) < 4.5) return false;
  // Random tokens mix character classes; hex ids (SHAs) and plain words do not clear both bars.
  const classes = [/[a-z]/, /[A-Z]/, /\d/].filter((re) => re.test(value)).length;
  return classes >= 2 && new Set(value).size >= 10;
}

function assignmentFinding(lineText: string, line: number): SecretFinding | undefined {
  const match = ASSIGNMENT_RE.exec(lineText);
  if (!match) return undefined;
  const value = match[1].replace(/["']+$/, '');
  if (value.length < 12 || isPlaceholder(value)) return undefined;
  return { kind: 'password/secret assignment', line };
}

function envFinding(lineText: string, line: number): SecretFinding | undefined {
  // Any .env-style KEY=value whose value is long and high-entropy. The generic
  // assignment rule above runs first for secret-named keys; this catches the rest.
  const match = ENV_LINE_RE.exec(lineText);
  if (!match) return undefined;
  const value = match[1].replace(/^["']|["']+$/g, '');
  if (!looksHighEntropy(value)) return undefined;
  return { kind: 'high-entropy env value', line };
}

/** Scan text line by line; returns the first high-confidence finding, if any. */
export function scanForSecrets(text: string): SecretFinding | undefined {
  if (typeof text !== 'string' || text.length === 0) return undefined;
  const lines = text.split(/\r\n|\r|\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const lineText = lines[i];
    for (const rule of PATTERNS) {
      if (rule.re.test(lineText)) return { kind: rule.kind, line: i + 1 };
    }
    const assigned = assignmentFinding(lineText, i + 1);
    if (assigned) return assigned;
    const env = envFinding(lineText, i + 1);
    if (env) return env;
  }
  return undefined;
}

/**
 * Refuse an outgoing text when it trips the guard. `field` names the text
 * being sent ("message body", "caption", ...) for the error message.
 * Throws an error naming only the finding kind and line — never the secret.
 */
export function assertNoSecrets(
  text: string | undefined,
  field: string,
  allowSecrets: boolean | undefined,
): void {
  if (allowSecrets === true || !text) return;
  const finding = scanForSecrets(text);
  if (!finding) return;
  throw new Error(
    `Refused: possible ${finding.kind} in ${field} on line ${finding.line}. ` +
      'Remove it before posting, or retry with allowSecrets: true if this is a false positive.',
  );
}
