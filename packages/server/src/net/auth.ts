import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/** 32 random bytes, base64url - peer secrets are never stored in plaintext. */
export function generatePeerSecret(): string {
  return randomBytes(32).toString('base64url');
}

export function hashPeerSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

/** Constant-time comparison of the hashes (never of the raw secrets). */
export function verifyPeerSecret(secret: string, storedHash: string): boolean {
  const given = Buffer.from(hashPeerSecret(secret), 'hex');
  const expected = Buffer.from(storedHash, 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Sliding-window rate limiter for failed authentication attempts. */
export class AuthRateLimiter {
  private readonly failures = new Map<string, number[]>();

  constructor(
    private readonly maxAttempts = 10,
    private readonly windowMs = 60_000,
  ) {}

  private prune(key: string, now: number): number[] {
    const timestamps = this.failures.get(key);
    if (!timestamps) return [];
    const cutoff = now - this.windowMs;
    const pruned = timestamps.filter((ts) => ts > cutoff);
    if (pruned.length === 0) {
      this.failures.delete(key);
    } else if (pruned.length !== timestamps.length) {
      this.failures.set(key, pruned);
    }
    return pruned;
  }

  isLimited(key: string, now = Date.now()): boolean {
    const timestamps = this.prune(key, now);
    return timestamps.length >= this.maxAttempts;
  }

  recordFailure(key: string, now = Date.now()): void {
    const timestamps = this.prune(key, now);
    timestamps.push(now);
    this.failures.set(key, timestamps);
  }

  reset(key: string): void {
    this.failures.delete(key);
  }
}
