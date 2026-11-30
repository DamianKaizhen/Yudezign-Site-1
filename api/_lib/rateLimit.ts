import type { VercelRequest } from '@vercel/node';

/**
 * Small in-memory attempt counter, keyed by caller.
 *
 * It lives in one serverless instance, so it slows a caller down rather than
 * stopping a distributed attack: instances are reused for bursts of requests,
 * which is exactly the password-guessing pattern, but a fresh instance starts
 * from zero. A hard limit needs a shared store (or Vercel's firewall rules).
 */

interface Bucket {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, Bucket>();
const MAX_BUCKETS = 5000;

export function clientIp(request: VercelRequest): string {
  const forwarded = request.headers['x-forwarded-for'];
  if (typeof forwarded === 'string') return forwarded.split(',')[0].trim();
  if (Array.isArray(forwarded)) return forwarded[0];
  return request.socket?.remoteAddress || 'unknown';
}

/** Seconds the caller still has to wait, or 0 when they are under the limit. */
export function retryAfter(key: string, limit: number): number {
  const bucket = buckets.get(key);
  if (!bucket) return 0;
  const now = Date.now();
  if (bucket.resetAt <= now) {
    buckets.delete(key);
    return 0;
  }
  return bucket.count >= limit ? Math.ceil((bucket.resetAt - now) / 1000) : 0;
}

/** Count one attempt against the key; the window starts at the first attempt. */
export function recordAttempt(key: string, windowMs: number): void {
  const now = Date.now();
  const bucket = buckets.get(key);
  if (bucket && bucket.resetAt > now) {
    bucket.count += 1;
    return;
  }
  if (buckets.size >= MAX_BUCKETS) {
    for (const [k, b] of buckets) if (b.resetAt <= now) buckets.delete(k);
    if (buckets.size >= MAX_BUCKETS) buckets.clear();
  }
  buckets.set(key, { count: 1, resetAt: now + windowMs });
}

export function clearAttempts(key: string): void {
  buckets.delete(key);
}
