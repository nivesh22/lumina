/**
 * Per-user token bucket, in memory (DESIGN.md, Trade-offs: one gateway instance, so a
 * per-instance limit is the real limit). A user can burst `perMinute` requests and then
 * gets `perMinute` more per minute. It guards the expensive routes only: limiting the
 * Spaces panel's 1.5 s poll would break the UI, and limiting it buys nothing.
 */
export class RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();

  constructor(private readonly perMinute: number) {}

  /** Takes one token. Returns null if allowed, or when the next token arrives if not. */
  take(userId: string, now = Date.now()): Date | null {
    const rate = this.perMinute / 60_000;
    const b = this.buckets.get(userId) ?? { tokens: this.perMinute, at: now };
    b.tokens = Math.min(this.perMinute, b.tokens + (now - b.at) * rate);
    b.at = now;
    this.buckets.set(userId, b);
    if (b.tokens >= 1) {
      b.tokens -= 1;
      return null;
    }
    return new Date(now + Math.ceil((1 - b.tokens) / rate));
  }

  /** Drop buckets that have refilled completely; they hold no information. */
  sweep(now = Date.now()): void {
    for (const [user, b] of this.buckets) {
      if (b.tokens + (now - b.at) * (this.perMinute / 60_000) >= this.perMinute) this.buckets.delete(user);
    }
  }
}
