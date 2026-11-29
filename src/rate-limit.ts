import { isIP } from 'node:net';

export interface RateLimitAllow {
  ok: true;
  remaining: number;
}

export interface RateLimitDeny {
  ok: false;
  retryAfter: number;
}

export type RateLimitDecision = RateLimitAllow | RateLimitDeny;

interface Bucket {
  tokens: number;
  updatedAt: number;
}

/**
 * Per-key token bucket. Used for unauthenticated MCP methods and for
 * requests that fail authentication, so one address cannot flood discovery
 * or the 401 path. Successful authenticated calls do not consume a token.
 */
export class TokenBucketLimiter {
  private readonly buckets = new Map<string, Bucket>();

  constructor(
    private readonly capacity: number,
    private readonly refillPerSec: number,
    private readonly now: () => number = Date.now,
    private readonly maxBuckets = 10_000,
    private readonly idleMs = 10 * 60 * 1000,
  ) {}

  take(key: string): RateLimitDecision {
    const now = this.now();
    this.evict(now, key);

    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { tokens: this.capacity, updatedAt: now };
      this.buckets.set(key, bucket);
    } else if (this.refillPerSec > 0) {
      const elapsedSec = Math.max(0, (now - bucket.updatedAt) / 1000);
      bucket.tokens = Math.min(this.capacity, bucket.tokens + elapsedSec * this.refillPerSec);
      bucket.updatedAt = now;
    }

    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return { ok: true, remaining: Math.floor(bucket.tokens) };
    }

    const retryAfter =
      this.refillPerSec > 0
        ? Math.max(1, Math.ceil((1 - bucket.tokens) / this.refillPerSec))
        : 60;
    return { ok: false, retryAfter };
  }

  private evict(now: number, keep: string): void {
    if (this.buckets.size <= this.maxBuckets && this.buckets.size < 256) return;
    for (const [key, bucket] of this.buckets) {
      if (key === keep) continue;
      if (now - bucket.updatedAt > this.idleMs) this.buckets.delete(key);
    }
    while (this.buckets.size > this.maxBuckets) {
      const oldest = this.buckets.keys().next().value;
      if (oldest === undefined || oldest === keep) break;
      this.buckets.delete(oldest);
    }
  }
}

export function normalizeIp(ip: string | undefined): string {
  if (!ip) return 'unknown';
  const trimmed = ip.trim();
  if (trimmed.startsWith('::ffff:')) return trimmed.slice('::ffff:'.length);
  return trimmed;
}

/**
 * Client address for the rate-limit key. X-Forwarded-For is ignored unless
 * the process is explicitly behind a trusted proxy, so callers cannot pick
 * their own bucket.
 */
export function clientAddress(
  remoteAddress: string | undefined,
  forwardedFor: string | string[] | undefined,
  trustProxy: boolean,
): string {
  if (trustProxy) {
    const raw = Array.isArray(forwardedFor) ? forwardedFor[0] : forwardedFor;
    const first = raw?.split(',')[0]?.trim() ?? '';
    if (first.length > 0 && first.length <= 64 && isIP(first) !== 0) {
      return normalizeIp(first);
    }
  }
  return normalizeIp(remoteAddress);
}
