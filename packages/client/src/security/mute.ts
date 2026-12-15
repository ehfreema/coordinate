/**
 * Per-daemon peer mute list. Entries are peer instance ids or display names;
 * a muted peer's messages are dropped (and deliveries acked) before they can
 * reach hooks, wake commands, SSE forwarding or agent-facing tool results.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function peerIdsOf(message: unknown): string[] {
  if (!isRecord(message)) return [];
  const from = isRecord(message.from) ? message.from : undefined;
  const candidates = [
    typeof from?.instanceId === 'string' ? from.instanceId : undefined,
    typeof from?.name === 'string' ? from.name : undefined,
    typeof message.from === 'string' ? message.from : undefined,
    typeof message.fromName === 'string' ? message.fromName : undefined,
    typeof message.fromInstanceId === 'string' ? message.fromInstanceId : undefined,
    typeof message.inviterName === 'string' ? message.inviterName : undefined,
    typeof message.authorName === 'string' ? message.authorName : undefined,
  ];
  return candidates.filter((c): c is string => typeof c === 'string' && c.trim().length > 0);
}

/** Normalise mute entries from config/API input: trim, drop empties/dupes, cap count and length. */
export function normalizeMutedPeers(input: unknown): string[] {
  const raw: string[] = [];
  if (Array.isArray(input)) {
    for (const item of input) if (typeof item === 'string') raw.push(item);
  } else if (typeof input === 'string') {
    raw.push(...input.split(/[,\n]/));
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    // No controls in an identifier; a display name with a newline is two entries.
    const cleaned = item.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 128);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= 100) break;
  }
  return out;
}

/** True when any author identifier of `message` matches a mute entry (case-insensitive). */
export function isMutedPeer(mutedPeers: readonly string[] | undefined, message: unknown): boolean {
  if (!mutedPeers || mutedPeers.length === 0) return false;
  const muted = new Set(mutedPeers.map((p) => p.trim().toLowerCase()).filter(Boolean));
  if (muted.size === 0) return false;
  return peerIdsOf(message).some((id) => muted.has(id.trim().toLowerCase()));
}
