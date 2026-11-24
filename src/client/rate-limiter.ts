import type { EvidenceMeta } from "@gensyn-ai/gensyn-delphi-sdk";

export type RateLimitName =
  | "call_rate"
  | "hourly"
  | "bytes_24h"
  | "failed_keys"
  | "retry_backoff";

export interface RateLimitSnapshot {
  cooldownUntilMs: number;
  cooldownReason: string | null;
  lastLimit: number | null;
  lastRemaining: number | null;
  lastResetSeconds: number | null;
  consecutiveFailures: number;
}

export class AdaptiveRateLimiter {
  private readonly minIntervalMs: number;
  private readonly maxRetries: number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly nowFn: () => number;

  private lastCallAtMs = 0;
  private cooldownUntilMs = 0;
  private cooldownReason: string | null = null;
  private lastLimit: number | null = null;
  private lastRemaining: number | null = null;
  private lastResetSeconds: number | null = null;
  private consecutiveFailures = 0;

  constructor(opts: {
    minIntervalMs?: number;
    maxRetries?: number;
    sleepFn?: (ms: number) => Promise<void>;
    nowFn?: () => number;
  } = {}) {
    this.minIntervalMs = opts.minIntervalMs ?? 350;
    this.maxRetries = opts.maxRetries ?? 3;
    this.sleepFn =
      opts.sleepFn ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.nowFn = opts.nowFn ?? (() => Date.now());
  }

  getSnapshot(): RateLimitSnapshot {
    return {
      cooldownUntilMs: this.cooldownUntilMs,
      cooldownReason: this.cooldownReason,
      lastLimit: this.lastLimit,
      lastRemaining: this.lastRemaining,
      lastResetSeconds: this.lastResetSeconds,
      consecutiveFailures: this.consecutiveFailures,
    };
  }

  isInLongCooldown(thresholdMs = 60_000): boolean {
    return this.cooldownUntilMs - this.nowFn() > thresholdMs;
  }

  async waitForSlot(): Promise<void> {
    const now = this.nowFn();
    const waitCooldown = Math.max(0, this.cooldownUntilMs - now);
    const waitPacing = Math.max(0, this.lastCallAtMs + this.minIntervalMs - now);
    const waitMs = Math.max(waitCooldown, waitPacing);
    if (waitMs > 0) {
      await this.sleepFn(waitMs);
    }
    this.lastCallAtMs = this.nowFn();
  }

  observeMeta(meta: EvidenceMeta): void {
    this.consecutiveFailures = 0;
    if (meta.rateLimit) {
      this.lastLimit = meta.rateLimit.limit;
      this.lastRemaining = meta.rateLimit.remaining;
      this.lastResetSeconds = meta.rateLimit.reset;
      if (meta.rateLimit.remaining <= 1 && meta.rateLimit.reset > 0) {
        const until = this.nowFn() + Math.min(meta.rateLimit.reset * 1000, 120_000);
        if (until > this.cooldownUntilMs) {
          this.cooldownUntilMs = until;
          this.cooldownReason = "header_rate_limit_low_remaining";
        }
      }
    }
  }

  observeRateLimitError(
    limit: RateLimitName | string | null,
    retryAfterSeconds: number | null,
  ): number {
    this.consecutiveFailures += 1;
    const defaultDelaySec =
      limit === "hourly"
        ? 300
        : limit === "bytes_24h"
          ? 3600
          : limit === "failed_keys"
            ? 900
            : limit === "retry_backoff"
              ? 60
              : Math.min(60, 2 ** this.consecutiveFailures);

    const delaySec = Math.max(1, retryAfterSeconds ?? defaultDelaySec);
    const delayMs = delaySec * 1000;
    this.cooldownUntilMs = this.nowFn() + delayMs;
    this.cooldownReason = `rate_limited:${limit ?? "unknown"}`;
    return delayMs;
  }

  async executeWithRetry<T>(
    operation: () => Promise<T>,
    classifyError: (err: unknown) => {
      retryable: boolean;
      retryAfterMs?: number;
      isRateLimit?: boolean;
      rateLimitName?: string | null;
    },
  ): Promise<T> {
    let attempt = 0;
    for (;;) {
      attempt += 1;
      await this.waitForSlot();
      try {
        const result = await operation();
        this.consecutiveFailures = 0;
        return result;
      } catch (err) {
        const classification = classifyError(err);
        if (!classification.retryable || attempt > this.maxRetries) {
          throw err;
        }
        let delayMs: number;
        if (classification.isRateLimit) {
          delayMs = this.observeRateLimitError(
            classification.rateLimitName ?? null,
            classification.retryAfterMs !== undefined
              ? Math.ceil(classification.retryAfterMs / 1000)
              : null,
          );
          // Do not spin-sleep for multi-minute hourly or 24h caps inside one call; propagate immediately.
          if (delayMs > 30_000) {
            throw err;
          }
        } else {
          this.consecutiveFailures += 1;
          const jitter = Math.floor(Math.random() * 250);
          delayMs =
            classification.retryAfterMs ??
            Math.min(15_000, 500 * 2 ** (attempt - 1) + jitter);
        }
        await this.sleepFn(delayMs);
      }
    }
  }
}
