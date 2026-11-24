import type { EvidenceMeta } from "@gensyn-ai/gensyn-delphi-sdk";
import type { TelemetryLogger } from "../observability/telemetry.js";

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

export interface DomainBucketConfig {
  capacity: number;
  refillPerSec: number;
}

export interface DomainCircuitState {
  host: string;
  consecutiveFailures: number;
  openUntilMs: number;
}

const DEFAULT_DOMAIN_LIMITS: Record<string, DomainBucketConfig> = {
  "delphi.fyi": { capacity: 6, refillPerSec: 3 },
  "api.delphi.fyi": { capacity: 6, refillPerSec: 3 },
  "agent-competition.gensyn.ai": { capacity: 5, refillPerSec: 2 },
  "fred.stlouisfed.org": { capacity: 6, refillPerSec: 3 },
  "www.federalreserve.gov": { capacity: 5, refillPerSec: 2 },
  "api.fiscaldata.treasury.gov": { capacity: 6, refillPerSec: 3 },
  "home.treasury.gov": { capacity: 3, refillPerSec: 1 },
  "api.llama.fi": { capacity: 8, refillPerSec: 4 },
  "stablecoins.llama.fi": { capacity: 6, refillPerSec: 3 },
  "yields.llama.fi": { capacity: 6, refillPerSec: 3 },
  "api.coingecko.com": { capacity: 3, refillPerSec: 0.5 },
  "api.binance.com": { capacity: 10, refillPerSec: 5 },
  "api.hyperliquid.xyz": { capacity: 8, refillPerSec: 4 },
  "gamma-api.polymarket.com": { capacity: 8, refillPerSec: 4 },
  "efts.sec.gov": { capacity: 5, refillPerSec: 4 },
  "www.sec.gov": { capacity: 5, refillPerSec: 4 },
  "export.arxiv.org": { capacity: 3, refillPerSec: 1 },
  "api.github.com": { capacity: 4, refillPerSec: 1 },
  "raw.githubusercontent.com": { capacity: 8, refillPerSec: 4 },
  "api.gdeltproject.org": { capacity: 3, refillPerSec: 1 },
};

interface TokenBucketState {
  capacity: number;
  refillPerSec: number;
  tokens: number;
  lastRefillMs: number;
  blockedUntilMs: number;
}

/**
 * Per-domain token-bucket rate limiter + lightweight circuit breaker.
 * Prevents external API bursts from tripping 429s and isolates flaky hosts.
 */
export class DomainTokenBucketLimiter {
  private readonly buckets = new Map<string, TokenBucketState>();
  private readonly circuits = new Map<string, DomainCircuitState>();
  private readonly overrides: Record<string, DomainBucketConfig>;
  private readonly defaultConfig: DomainBucketConfig;
  private readonly circuitFailureThreshold: number;
  private readonly circuitOpenMs: number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly nowFn: () => number;

  constructor(opts: {
    overrides?: Record<string, DomainBucketConfig>;
    defaultConfig?: DomainBucketConfig;
    circuitFailureThreshold?: number;
    circuitOpenMs?: number;
    sleepFn?: (ms: number) => Promise<void>;
    nowFn?: () => number;
  } = {}) {
    this.overrides = { ...DEFAULT_DOMAIN_LIMITS, ...(opts.overrides ?? {}) };
    this.defaultConfig = opts.defaultConfig ?? { capacity: 5, refillPerSec: 3 };
    this.circuitFailureThreshold = opts.circuitFailureThreshold ?? 4;
    this.circuitOpenMs = opts.circuitOpenMs ?? 45_000;
    this.sleepFn =
      opts.sleepFn ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.nowFn = opts.nowFn ?? (() => Date.now());
  }

  private getOrCreateBucket(host: string): TokenBucketState {
    const key = host.toLowerCase();
    let bucket = this.buckets.get(key);
    if (!bucket) {
      const cfg = this.overrides[key] ?? this.defaultConfig;
      bucket = {
        capacity: cfg.capacity,
        refillPerSec: cfg.refillPerSec,
        tokens: cfg.capacity,
        lastRefillMs: this.nowFn(),
        blockedUntilMs: 0,
      };
      this.buckets.set(key, bucket);
    }
    return bucket;
  }

  private refill(bucket: TokenBucketState, now: number): void {
    const elapsedSec = Math.max(0, (now - bucket.lastRefillMs) / 1000);
    if (elapsedSec > 0) {
      bucket.tokens = Math.min(
        bucket.capacity,
        bucket.tokens + elapsedSec * bucket.refillPerSec,
      );
      bucket.lastRefillMs = now;
    }
  }

  isCircuitOpen(host: string): boolean {
    const state = this.circuits.get(host.toLowerCase());
    if (!state) return false;
    return this.nowFn() < state.openUntilMs;
  }

  getCircuitStates(): DomainCircuitState[] {
    return Array.from(this.circuits.values());
  }

  recordSuccess(host: string): void {
    const key = host.toLowerCase();
    const state = this.circuits.get(key);
    if (state) {
      state.consecutiveFailures = 0;
      state.openUntilMs = 0;
    }
  }

  recordFailure(host: string): { circuitOpened: boolean; openUntilMs: number } {
    const key = host.toLowerCase();
    let state = this.circuits.get(key);
    if (!state) {
      state = { host: key, consecutiveFailures: 0, openUntilMs: 0 };
      this.circuits.set(key, state);
    }
    state.consecutiveFailures += 1;
    if (state.consecutiveFailures >= this.circuitFailureThreshold) {
      state.openUntilMs = this.nowFn() + this.circuitOpenMs;
      return { circuitOpened: true, openUntilMs: state.openUntilMs };
    }
    return { circuitOpened: false, openUntilMs: 0 };
  }

  penalizeHost(host: string, delayMs: number): void {
    const bucket = this.getOrCreateBucket(host);
    const until = this.nowFn() + Math.max(0, delayMs);
    if (until > bucket.blockedUntilMs) {
      bucket.blockedUntilMs = until;
    }
    bucket.tokens = 0;
  }

  async acquire(host: string): Promise<void> {
    const bucket = this.getOrCreateBucket(host);
    for (;;) {
      const now = this.nowFn();
      if (bucket.blockedUntilMs > now) {
        await this.sleepFn(bucket.blockedUntilMs - now);
        continue;
      }
      this.refill(bucket, now);
      if (bucket.tokens >= 1) {
        bucket.tokens -= 1;
        return;
      }
      const needed = 1 - bucket.tokens;
      const waitMs = Math.max(10, Math.ceil((needed / bucket.refillPerSec) * 1000));
      await this.sleepFn(waitMs);
    }
  }
}

export function parseRetryAfterHeaderMs(
  headerValue: string | null,
  nowMs = Date.now(),
): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return Math.max(0, Math.ceil(Number(trimmed) * 1000));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - nowMs);
  }
  return null;
}

export function computeJitteredBackoffMs(opts: {
  attempt: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  randomFn?: () => number;
}): number {
  const base = opts.baseDelayMs ?? 400;
  const max = opts.maxDelayMs ?? 15_000;
  const rand = opts.randomFn ?? Math.random;
  const exp = Math.min(max, base * 2 ** Math.max(0, opts.attempt - 1));
  // Equal jitter: [exp/2, exp] ensures bounded minimum wait while preventing thundering herds.
  const half = exp * 0.5;
  return Math.round(half + rand() * half);
}

/**
 * Hardened HTTP client with per-domain token-bucket rate limiting,
 * Retry-After compliance, exponential backoff + jitter on 429/5xx/network errors,
 * per-domain circuit breaker, and structured telemetry hooks.
 */
export class ResilientHttpClient {
  private readonly fetchFn: typeof fetch;
  private readonly domainLimiter: DomainTokenBucketLimiter;
  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly maxRetryAfterWaitMs: number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly nowFn: () => number;
  private readonly randomFn: () => number;
  private readonly telemetry?: TelemetryLogger;

  constructor(opts: {
    fetchFn?: typeof fetch;
    domainLimiter?: DomainTokenBucketLimiter;
    maxRetries?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    maxRetryAfterWaitMs?: number;
    sleepFn?: (ms: number) => Promise<void>;
    nowFn?: () => number;
    randomFn?: () => number;
    telemetry?: TelemetryLogger;
  } = {}) {
    this.fetchFn = opts.fetchFn ?? ((...args) => fetch(...args));
    this.sleepFn =
      opts.sleepFn ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.nowFn = opts.nowFn ?? (() => Date.now());
    this.randomFn = opts.randomFn ?? Math.random;
    this.domainLimiter =
      opts.domainLimiter ??
      new DomainTokenBucketLimiter({
        sleepFn: this.sleepFn,
        nowFn: this.nowFn,
      });
    this.maxRetries = opts.maxRetries ?? 3;
    this.baseDelayMs = opts.baseDelayMs ?? 350;
    this.maxDelayMs = opts.maxDelayMs ?? 12_000;
    this.maxRetryAfterWaitMs = opts.maxRetryAfterWaitMs ?? 20_000;
    this.telemetry = opts.telemetry;
  }

  getDomainLimiter(): DomainTokenBucketLimiter {
    return this.domainLimiter;
  }

  async fetch(
    input: string | URL | Request,
    init?: RequestInit & { timeoutMs?: number; bypassCircuitBreaker?: boolean },
  ): Promise<Response> {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    let host = "unknown";
    try {
      host = new URL(urlStr).hostname.toLowerCase();
    } catch {
      host = "unknown";
    }

    if (!init?.bypassCircuitBreaker && this.domainLimiter.isCircuitOpen(host)) {
      throw new Error(`Circuit breaker open for host ${host}`);
    }

    const timeoutMs = init?.timeoutMs ?? 10_000;
    let attempt = 0;

    for (;;) {
      attempt += 1;
      await this.domainLimiter.acquire(host);

      const controller = new AbortController();
      const externalSignal = init?.signal;
      const onExternalAbort = () => controller.abort(externalSignal?.reason);
      if (externalSignal) {
        if (externalSignal.aborted) {
          controller.abort(externalSignal.reason);
        } else {
          externalSignal.addEventListener("abort", onExternalAbort, { once: true });
        }
      }
      const timer = setTimeout(() => controller.abort(new Error(`Timeout after ${timeoutMs}ms`)), timeoutMs);

      try {
        const { timeoutMs: _t, bypassCircuitBreaker: _b, ...fetchInit } = init ?? {};
        const res = await this.fetchFn(input, {
          ...fetchInit,
          signal: controller.signal,
        });

        if (res.status === 429) {
          const retryAfterMs = parseRetryAfterHeaderMs(
            res.headers.get("retry-after"),
            this.nowFn(),
          );
          const backoffMs =
            retryAfterMs !== null
              ? retryAfterMs
              : computeJitteredBackoffMs({
                  attempt,
                  baseDelayMs: this.baseDelayMs * 2,
                  maxDelayMs: this.maxDelayMs,
                  randomFn: this.randomFn,
                });

          this.domainLimiter.penalizeHost(host, Math.min(backoffMs, this.maxRetryAfterWaitMs));
          this.telemetry?.emit("warn", "http_rate_limited", {
            host,
            url: urlStr,
            status: 429,
            attempt,
            backoffMs,
          });

          if (attempt > this.maxRetries || backoffMs > this.maxRetryAfterWaitMs) {
            return res;
          }
          await this.sleepFn(backoffMs);
          continue;
        }

        if (res.status === 408 || (res.status >= 500 && res.status <= 599)) {
          const backoffMs = computeJitteredBackoffMs({
            attempt,
            baseDelayMs: this.baseDelayMs,
            maxDelayMs: this.maxDelayMs,
            randomFn: this.randomFn,
          });
          this.telemetry?.emit("warn", "http_retry", {
            host,
            url: urlStr,
            status: res.status,
            attempt,
            backoffMs,
          });
          if (attempt > this.maxRetries) {
            const cb = this.domainLimiter.recordFailure(host);
            if (cb.circuitOpened) {
              this.telemetry?.emit("warn", "circuit_breaker_open", {
                host,
                openUntilMs: cb.openUntilMs,
              });
            }
            return res;
          }
          await this.sleepFn(backoffMs);
          continue;
        }

        this.domainLimiter.recordSuccess(host);
        return res;
      } catch (err) {
        if (externalSignal?.aborted) {
          throw err;
        }
        const backoffMs = computeJitteredBackoffMs({
          attempt,
          baseDelayMs: this.baseDelayMs,
          maxDelayMs: this.maxDelayMs,
          randomFn: this.randomFn,
        });
        this.telemetry?.emit("warn", "http_retry", {
          host,
          url: urlStr,
          attempt,
          backoffMs,
          error: err instanceof Error ? err.message : String(err),
        });
        if (attempt > this.maxRetries) {
          const cb = this.domainLimiter.recordFailure(host);
          if (cb.circuitOpened) {
            this.telemetry?.emit("warn", "circuit_breaker_open", {
              host,
              openUntilMs: cb.openUntilMs,
            });
          }
          throw err;
        }
        await this.sleepFn(backoffMs);
      } finally {
        clearTimeout(timer);
        if (externalSignal) {
          externalSignal.removeEventListener("abort", onExternalAbort);
        }
      }
    }
  }
}

export class AdaptiveRateLimiter {
  private readonly minIntervalMs: number;
  private readonly maxRetries: number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly nowFn: () => number;
  private readonly randomFn: () => number;
  private readonly telemetry?: TelemetryLogger;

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
    randomFn?: () => number;
    telemetry?: TelemetryLogger;
  } = {}) {
    this.minIntervalMs = opts.minIntervalMs ?? 350;
    this.maxRetries = opts.maxRetries ?? 3;
    this.sleepFn =
      opts.sleepFn ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.nowFn = opts.nowFn ?? (() => Date.now());
    this.randomFn = opts.randomFn ?? Math.random;
    this.telemetry = opts.telemetry;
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

  resetCooldown(): void {
    this.cooldownUntilMs = 0;
    this.cooldownReason = null;
    this.consecutiveFailures = 0;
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

    const baseDelaySec = Math.max(1, retryAfterSeconds ?? defaultDelaySec);
    // Add up to 15% positive jitter so parallel workers never synchronize retries.
    const jitterMs = Math.round(baseDelaySec * 1000 * 0.15 * this.randomFn());
    const delayMs = baseDelaySec * 1000 + jitterMs;
    this.cooldownUntilMs = this.nowFn() + delayMs;
    this.cooldownReason = `rate_limited:${limit ?? "unknown"}`;
    this.telemetry?.emit("warn", "http_rate_limited", {
      limit: limit ?? "unknown",
      retryAfterSeconds,
      delayMs,
      consecutiveFailures: this.consecutiveFailures,
    });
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
          delayMs =
            classification.retryAfterMs ??
            computeJitteredBackoffMs({
              attempt,
              baseDelayMs: 500,
              maxDelayMs: 15_000,
              randomFn: this.randomFn,
            });
          this.telemetry?.emit("warn", "http_retry", {
            attempt,
            delayMs,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        await this.sleepFn(delayMs);
      }
    }
  }
}
