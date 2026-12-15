/* Pure timeline helpers shared by the Control Center feed. No DOM access:
   callers render every returned string with textContent. */

export function authorKey(author) {
  if (!author || typeof author !== 'object') return '';
  return String(author.instanceId || author.name || author.kind || '');
}

export function authorHue(authorOrKey) {
  const key =
    typeof authorOrKey === 'string' ? authorOrKey : authorKey(authorOrKey);
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  }
  return hash % 360;
}

const EVENT_LABELS = {
  join: 'joined',
  leave: 'left',
  claim: 'claimed',
  release: 'released',
  pause: 'paused',
  resume: 'resumed',
  budget: 'budget',
  close: 'closed',
};

export function eventLabel(kind) {
  return EVENT_LABELS[String(kind || '').toLowerCase()] || '';
}

export function participantsForThread(thread) {
  if (!thread || typeof thread !== 'object') return [];
  if (Array.isArray(thread.participants) && thread.participants.length) {
    return thread.participants.filter((p) => p && typeof p === 'object');
  }
  if (Array.isArray(thread.members)) {
    return thread.members
      .filter((p) => p && typeof p === 'object')
      .map((p) => ({ ...p, live: p.live !== false }));
  }
  return [];
}

export function participantName(participant) {
  if (!participant || typeof participant !== 'object') return '';
  return String(participant.displayName || participant.instanceId || participant.sessionId || '');
}

const SHA_RE = /(?<![0-9a-fA-F])[0-9a-fA-F]{7,40}(?![0-9a-fA-F])/g;
const COMMIT_URL_RE = /github\.com\/[^/\s]+\/[^/\s]+\/commit\/([0-9a-fA-F]{7,40})/gi;
const PR_URL_RE = /github\.com\/[^/\s]+\/[^/\s]+\/pull\/(\d+)/gi;
const PUSH_RE = /\b(?:git\s+push|pushed)\b/gi;
const RESOLVED_RE = /\bresolv(?:e|ed|es|ing)\b/gi;

/**
 * Git chips for a message: commit SHAs (body or refs), PR refs, and
 * pushed/resolved mentions, in order of appearance, de-duplicated.
 * Each chip is { label, mono } — SHAs/PRs are monospace, keywords are not.
 */
export function gitChipsForMessage(message) {
  const msg = message && typeof message === 'object' ? message : {};
  const body = typeof msg.body === 'string' ? msg.body : '';
  const refs = Array.isArray(msg.refs) ? msg.refs : [];
  const found = []; // { index, label, mono, key }
  const push = (index, label, mono) => {
    if (!label) return;
    found.push({ index: Number.isFinite(index) ? index : 0, label: String(label), mono: Boolean(mono) });
  };

  for (const match of body.matchAll(SHA_RE)) {
    if (/[a-fA-F]/.test(match[0])) push(match.index, match[0], true);
  }
  for (const match of body.matchAll(COMMIT_URL_RE)) push(match.index, match[1], true);
  for (const match of body.matchAll(PR_URL_RE)) push(match.index, `#${match[1]}`, true);
  for (const match of body.matchAll(PUSH_RE)) push(match.index, 'pushed', false);
  for (const match of body.matchAll(RESOLVED_RE)) push(match.index, 'resolved', false);

  // SHA-in-body matches inside a commit URL are duplicates of the URL chip.
  for (const ref of refs) {
    const text = typeof ref === 'string' || typeof ref === 'number' ? String(ref) : '';
    if (!text) continue;
    const commit = COMMIT_URL_RE.exec(text);
    COMMIT_URL_RE.lastIndex = 0;
    if (commit) push(Number.MAX_SAFE_INTEGER - 2, commit[1], true);
    const pr = PR_URL_RE.exec(text);
    PR_URL_RE.lastIndex = 0;
    if (pr) push(Number.MAX_SAFE_INTEGER - 1, `#${pr[1]}`, true);
    if (/^[0-9a-fA-F]{7,40}$/.test(text) && /[a-fA-F]/.test(text)) {
      push(Number.MAX_SAFE_INTEGER, text, true);
    }
    if (/\b(?:git\s+push|pushed)\b/i.test(text)) push(Number.MAX_SAFE_INTEGER, 'pushed', false);
    if (/\bresolv(?:e|ed|es|ing)\b/i.test(text)) push(Number.MAX_SAFE_INTEGER, 'resolved', false);
  }

  found.sort((a, b) => a.index - b.index);
  const seen = new Set();
  const chips = [];
  for (const chip of found) {
    const key = chip.mono ? `mono:${chip.label.toLowerCase()}` : `word:${chip.label}`;
    if (seen.has(key)) continue;
    seen.add(key);
    chips.push({ label: chip.label, mono: chip.mono });
    if (chips.length >= 8) break;
  }
  return chips;
}

export function isLongBody(body) {
  const text = typeof body === 'string' ? body : '';
  return text.length > 600 || (text.match(/\n/g) || []).length >= 12;
}

export function bodyPreview(body, max = 120) {
  const text = typeof body === 'string' ? body : '';
  const first = text.split('\n').map((l) => l.trim()).find(Boolean) || '';
  return first.length > max ? `${first.slice(0, max - 1)}…` : first;
}
