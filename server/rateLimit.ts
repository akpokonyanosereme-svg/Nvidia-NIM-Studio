import type { Request, Response, NextFunction } from 'express';

interface RateLimitBucket {
  timestamps: number[];
}

export interface RateLimiterOptions {
  windowMs: number;
  maxRequests: number;
  now?: () => number;
}

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetSeconds: number;
  retryAfterSeconds: number;
}

export class SlidingWindowRateLimiter {
  private readonly buckets = new Map<string, RateLimitBucket>();
  private readonly windowMs: number;
  private readonly maxRequests: number;
  private readonly now: () => number;

  constructor(options: RateLimiterOptions) {
    this.windowMs = options.windowMs;
    this.maxRequests = options.maxRequests;
    this.now = options.now ?? (() => Date.now());
  }

  check(key: string): RateLimitResult {
    const currentTime = this.now();
    const windowStart = currentTime - this.windowMs;

    // Periodic lazy cleanup if map grows large
    if (this.buckets.size > 2000) {
      for (const [k, b] of this.buckets.entries()) {
        const recent = b.timestamps.filter((t) => t > windowStart);
        if (recent.length === 0) {
          this.buckets.delete(k);
        } else {
          b.timestamps = recent;
        }
      }
    }

    const existing = this.buckets.get(key);
    const recentTimestamps = existing
      ? existing.timestamps.filter((ts) => ts > windowStart)
      : [];

    if (recentTimestamps.length >= this.maxRequests) {
      const oldestInWindow = recentTimestamps[0] ?? currentTime;
      const retryAfterMs = Math.max(1000, oldestInWindow + this.windowMs - currentTime);
      const retryAfterSeconds = Math.ceil(retryAfterMs / 1000);
      this.buckets.set(key, { timestamps: recentTimestamps });
      return {
        allowed: false,
        limit: this.maxRequests,
        remaining: 0,
        resetSeconds: retryAfterSeconds,
        retryAfterSeconds,
      };
    }

    recentTimestamps.push(currentTime);
    this.buckets.set(key, { timestamps: recentTimestamps });

    const remaining = Math.max(0, this.maxRequests - recentTimestamps.length);
    const oldest = recentTimestamps[0] ?? currentTime;
    const resetSeconds = Math.max(1, Math.ceil((oldest + this.windowMs - currentTime) / 1000));

    return {
      allowed: true,
      limit: this.maxRequests,
      remaining,
      resetSeconds,
      retryAfterSeconds: 0,
    };
  }
}

export function createRateLimitMiddleware(limiter: SlidingWindowRateLimiter) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const result = limiter.check(clientIp);

    res.setHeader('RateLimit-Limit', String(result.limit));
    res.setHeader('RateLimit-Remaining', String(result.remaining));
    res.setHeader('RateLimit-Reset', String(result.resetSeconds));

    if (!result.allowed) {
      res.setHeader('Retry-After', String(result.retryAfterSeconds));
      res.status(429).json({
        error: {
          code: 'RATE_LIMIT_EXCEEDED',
          message: `Too many requests. Please retry in ${result.retryAfterSeconds} seconds.`,
        },
      });
      return;
    }

    next();
  };
}
