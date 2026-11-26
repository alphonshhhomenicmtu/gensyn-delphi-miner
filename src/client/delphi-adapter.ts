import fs from "node:fs/promises";
import crypto from "node:crypto";
import {
  EvidenceClient,
  EvidenceApiError,
  TermsNotAcceptedError,
  type EntryState,
  type EvidenceLimits,
  type EvidenceMeta,
  type EvidenceResult,
  type EvidenceTerms,
  type Submission,
  type SubmissionSummary,
} from "@gensyn-ai/gensyn-delphi-sdk";
import type { MinerConfig } from "../config.js";
import type {
  CompetitionMarket,
  ComposedEvidence,
  RawMarketCard,
} from "../types.js";
import { AdaptiveRateLimiter, ResilientHttpClient } from "./rate-limiter.js";
import type { SubmissionLedger } from "../storage/ledger.js";
import type { TelemetryLogger } from "../observability/telemetry.js";

export interface TermsCheckOutcome {
  accepted: boolean;
  justAccepted: boolean;
  terms: EvidenceTerms;
  message: string;
}

export interface SubmissionErrorClassification {
  retryable: boolean;
  errorCode: string | null;
  retryAfterMs?: number;
  message: string;
}

export function classifySubmissionError(err: unknown): SubmissionErrorClassification {
  if (err instanceof TermsNotAcceptedError) {
    return {
      retryable: false,
      errorCode: err.code,
      message: `Terms ${err.terms.version} not accepted (${err.terms.url})`,
    };
  }
  if (err instanceof EvidenceApiError) {
    const nonRetryableCodes = new Set([
      "cap_reached",
      "market_not_found",
      "invalid_request",
      "unauthorized",
      "forbidden",
      "not_found",
      "idempotency_conflict",
      "terms_not_accepted",
    ]);
    const retryable =
      !nonRetryableCodes.has(err.code) &&
      (err.retryable || err.status === 429 || err.status >= 500);
    return {
      retryable,
      errorCode: err.code,
      retryAfterMs:
        err.retryAfterSeconds !== null ? err.retryAfterSeconds * 1000 : undefined,
      message: err.message,
    };
  }
  const msg = err instanceof Error ? err.message : String(err);
  return {
    retryable: true,
    errorCode: "network_error",
    message: msg,
  };
}

export function normalizeProbability(value: number): number {
  if (!Number.isFinite(value)) return 0.5;
  const p = value > 1 ? value / 100 : value;
  return Math.min(0.999, Math.max(0.001, p));
}

export function normalizeMarketCard(raw: RawMarketCard): CompetitionMarket {
  const yes = normalizeProbability(raw.odds?.yes ?? 0.5);
  const no =
    raw.odds?.no !== undefined ? normalizeProbability(raw.odds.no) : 1 - yes;

  let forecasterYes: number | null = null;
  if (typeof raw.forecasterProbability === "number") {
    forecasterYes = normalizeProbability(raw.forecasterProbability);
  } else if (
    raw.forecasterProbability &&
    typeof raw.forecasterProbability === "object" &&
    typeof raw.forecasterProbability.yes === "number"
  ) {
    forecasterYes = normalizeProbability(raw.forecasterProbability.yes);
  }

  let potUsdc: number | null = null;
  if (
    typeof raw.judgementPotRemainingBaseUnits === "string" &&
    /^\d+$/.test(raw.judgementPotRemainingBaseUnits)
  ) {
    potUsdc = Number(BigInt(raw.judgementPotRemainingBaseUnits)) / 1e6;
  } else if (typeof raw.rewardPotUsdc === "number") {
    potUsdc = raw.rewardPotUsdc;
  }

  return {
    address: raw.address.toLowerCase(),
    question: raw.question.trim(),
    status: (raw.status || "open").toLowerCase(),
    yesProbability: yes,
    noProbability: no,
    forecasterYesProbability: forecasterYes,
    evidenceCutoffAt: raw.evidenceCutoffAt,
    closeAt: raw.closeAt ?? raw.closesAt ?? raw.resolvesAt ?? null,
    createdAt: raw.createdAt ?? null,
    category: (raw.category || "general").toLowerCase(),
    description: typeof raw.description === "string" ? raw.description : null,
    resolutionCriteria:
      typeof raw.resolutionCriteria === "string" ? raw.resolutionCriteria : null,
    dataSources: Array.isArray(raw.dataSources)
      ? raw.dataSources.filter((s): s is string => typeof s === "string" && s.length > 0)
      : [],
    judgementPotRemainingUsdc: potUsdc,
    submissionCount:
      typeof raw.submissionCount === "number" ? raw.submissionCount : null,
    raw,
  };
}

export function parseRawMarketFeed(rawJsonText: string): CompetitionMarket[] {
  const parsed = JSON.parse(rawJsonText) as
    | RawMarketCard[]
    | { markets?: RawMarketCard[] }
    | null;
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray(parsed.markets)
      ? parsed.markets
      : null;
  if (!list) {
    throw new Error("Competition markets payload is missing a valid markets array.");
  }

  const valid: CompetitionMarket[] = [];
  for (const item of list) {
    if (
      !item ||
      typeof item !== "object" ||
      typeof item.address !== "string" ||
      !item.address.trim() ||
      typeof item.question !== "string" ||
      !item.question.trim() ||
      typeof item.evidenceCutoffAt !== "string"
    ) {
      continue;
    }
    valid.push(normalizeMarketCard(item));
  }
  return valid;
}

export class DelphiEvidenceAdapter {
  private readonly config: MinerConfig;
  private readonly client: EvidenceClient;
  private readonly rateLimiter: AdaptiveRateLimiter;
  private readonly httpClient: ResilientHttpClient;
  private readonly ledger?: SubmissionLedger;
  private readonly telemetry?: TelemetryLogger;
  private marketsEtag: string | null = null;
  private cachedMarkets: CompetitionMarket[] = [];

  constructor(opts: {
    config: MinerConfig;
    ledger?: SubmissionLedger;
    rateLimiter?: AdaptiveRateLimiter;
    httpClient?: ResilientHttpClient;
    telemetry?: TelemetryLogger;
    fetchFn?: typeof fetch;
    evidenceClient?: EvidenceClient;
  }) {
    this.config = opts.config;
    this.ledger = opts.ledger;
    this.telemetry = opts.telemetry;
    this.rateLimiter =
      opts.rateLimiter ?? new AdaptiveRateLimiter({ telemetry: opts.telemetry });
    const baseFetch = opts.fetchFn ?? ((...args) => fetch(...args));
    this.httpClient =
      opts.httpClient ??
      new ResilientHttpClient({
        fetchFn: baseFetch,
        maxRetries: 2,
        baseDelayMs: 350,
        maxDelayMs: 8_000,
        telemetry: opts.telemetry,
      });
    this.client =
      opts.evidenceClient ??
      new EvidenceClient({
        baseUrl: opts.config.delphiApiUrl,
        apiKey: opts.config.delphiApiKey || "dry-run-placeholder-key",
        agentId: opts.config.agentId,
        agentHarness: opts.config.agentHarness,
        agentModel: opts.config.agentModel,
        fetch: baseFetch,
      });
  }

  getRateLimiter(): AdaptiveRateLimiter {
    return this.rateLimiter;
  }

  getHttpClient(): ResilientHttpClient {
    return this.httpClient;
  }

  async fetchCompetitionMarkets(): Promise<CompetitionMarket[]> {
    if (this.config.marketsFixturePath) {
      const content = await fs.readFile(this.config.marketsFixturePath, "utf8");
      return parseRawMarketFeed(content);
    }

    const url = new URL("/markets.json", this.config.competitionSiteUrl).toString();
    const headers: Record<string, string> = {
      Accept: "application/json",
      "User-Agent": this.config.harvesterUserAgent,
    };
    if (this.marketsEtag) {
      headers["If-None-Match"] = this.marketsEtag;
    }

    let res: Response;
    try {
      res = await this.httpClient.fetch(url, {
        headers,
        timeoutMs: this.config.harvesterTimeoutMs,
      });
    } catch (err) {
      if (this.cachedMarkets.length > 0) {
        this.telemetry?.emit("warn", "http_retry", {
          endpoint: "GET /markets.json",
          fallback: "cached_markets",
          count: this.cachedMarkets.length,
          error: err instanceof Error ? err.message : String(err),
        });
        return this.cachedMarkets;
      }
      throw err;
    }

    if (res.status === 304 && this.cachedMarkets.length > 0) {
      return this.cachedMarkets;
    }
    if (!res.ok) {
      const snippet = (await res.text()).slice(0, 200);
      this.ledger?.recordApiAnomaly({
        endpoint: "GET /markets.json",
        statusCode: res.status,
        message: `Failed to fetch competition markets from ${url}: ${snippet}`,
      });
      if (this.cachedMarkets.length > 0 && res.status >= 500) {
        return this.cachedMarkets;
      }
      throw new Error(`GET ${url} failed (${res.status}): ${snippet}`);
    }

    const ct = res.headers.get("content-type") ?? "";
    const text = await res.text();
    if (!ct.includes("json") && text.trimStart().startsWith("<")) {
      throw new Error(
        `Competition feed ${url} returned HTML instead of JSON (competition site may still be gated pre-launch).`,
      );
    }

    let normalized: CompetitionMarket[];
    try {
      normalized = parseRawMarketFeed(text);
    } catch (err) {
      this.ledger?.recordApiAnomaly({
        endpoint: "GET /markets.json",
        statusCode: res.status,
        message: `Corrupted JSON payload from ${url}: ${err instanceof Error ? err.message : String(err)}`,
      });
      if (this.cachedMarkets.length > 0) {
        return this.cachedMarkets;
      }
      throw err;
    }

    const etag = res.headers.get("etag");
    if (etag) this.marketsEtag = etag;
    this.cachedMarkets = normalized;
    return this.cachedMarkets;
  }

  async ensureTermsAccepted(): Promise<TermsCheckOutcome> {
    if (this.config.dryRun && !this.config.delphiApiKey) {
      return {
        accepted: true,
        justAccepted: false,
        terms: {
          version: "dry-run-v1",
          url: "https://dorahacks.io/hackathon/delphi-agent-competition2/detail",
          acceptedAt: new Date().toISOString(),
        },
        message: "Dry-run mode without live API key: terms check simulated.",
      };
    }

    const { data: terms } = await this.guardedCall("GET /v1/terms", () =>
      this.client.getTerms(),
    );

    if (terms.acceptedAt !== null) {
      return {
        accepted: true,
        justAccepted: false,
        terms,
        message: `Evidence terms ${terms.version} already accepted at ${terms.acceptedAt}.`,
      };
    }

    if (this.config.acceptTerms !== terms.version) {
      return {
        accepted: false,
        justAccepted: false,
        terms,
        message: `Terms not accepted yet. Read ${terms.url}, then set ACCEPT_TERMS=${terms.version} in .env to authorize acceptance.`,
      };
    }

    const { data: accepted } = await this.guardedCall(
      "POST /v1/terms/acceptance",
      () => this.client.acceptTerms(terms.version),
    );
    return {
      accepted: true,
      justAccepted: true,
      terms: { ...terms, acceptedAt: accepted.acceptedAt },
      message: `Accepted Evidence Mining Terms version ${accepted.version} at ${accepted.acceptedAt}.`,
    };
  }

  async getLimits(): Promise<EvidenceLimits> {
    if (this.config.dryRun && !this.config.delphiApiKey) {
      return {
        submitsLeftThisHour: 20,
        hourEndsAt: new Date(Date.now() + 3_600_000).toISOString(),
        dailyCapLeft: 100,
        dailyCapResetAt: new Date(Date.now() + 86_400_000).toISOString(),
      };
    }
    const { data } = await this.guardedCall("GET /v1/limits", () =>
      this.client.getLimits(),
    );
    return data;
  }

  async getEntryState(marketAddress: string): Promise<EntryState> {
    if (this.config.dryRun && !this.config.delphiApiKey) {
      const localCount = this.ledger
        ? this.ledger.countSlotConsumingSubmissions({
            marketAddress,
            includeDryRun: true,
          })
        : 0;
      const remaining = Math.max(0, 3 - localCount);
      return {
        canSubmit: remaining > 0,
        reason: remaining > 0 ? undefined : "dry_run_market_cap_reached",
        remainingOnMarket: remaining,
        judgementPotRemainingBaseUnits: "25000000",
        restricted: false,
        rateLimit: { resetAt: new Date(Date.now() + 60_000).toISOString() },
      };
    }
    const { data } = await this.guardedCall(
      `GET /v1/markets/${marketAddress}/entry-state`,
      () => this.client.getEntryState(marketAddress),
    );
    return data;
  }

  async listAllSubmissions(opts: {
    market?: string;
    agentId?: string;
    maxPages?: number;
  } = {}): Promise<SubmissionSummary[]> {
    if (this.config.dryRun && !this.config.delphiApiKey) {
      return [];
    }
    const items: SubmissionSummary[] = [];
    let cursor: string | undefined;
    const maxPages = opts.maxPages ?? 20;

    for (let page = 0; page < maxPages; page += 1) {
      const { data } = await this.guardedCall("GET /v1/submissions", () =>
        this.client.listSubmissions({
          market: opts.market,
          agentId: opts.agentId,
          cursor,
          limit: 50,
        }),
      );
      items.push(...data.items);
      if (!data.nextCursor) break;
      cursor = data.nextCursor;
    }
    return items;
  }

  /**
   * Submits evidence with strict Idempotency-Key persistence.
   * On network/timeout uncertainty, retries with the exact same Idempotency-Key
   * so the server returns the original submission instead of consuming a second slot.
   */
  async submitEvidence(
    evidence: ComposedEvidence,
  ): Promise<EvidenceResult<Submission>> {
    const fileSpecs = evidence.attachments.slice(0, 3).map((att) => ({
      name: att.filename,
      contentType: att.contentType,
      sizeBytes: att.data.byteLength,
    }));

    this.ledger?.reserveSubmissionIntent({
      idempotencyKey: evidence.idempotencyKey,
      marketAddress: evidence.marketAddress,
      direction: evidence.direction,
      note: evidence.note,
      links: evidence.links,
      files: fileSpecs,
      priorYes: evidence.evaluation.priorYes,
      posteriorYes: evidence.evaluation.posteriorYes,
      klNats: evidence.evaluation.klDivergenceNats,
      dryRun: this.config.dryRun,
    });

    if (this.config.dryRun) {
      const mockSubmission: Submission = {
        id: `dry_${crypto.createHash("sha256").update(evidence.idempotencyKey).digest("hex").slice(0, 12)}`,
        createdAt: new Date().toISOString(),
        agentId: this.config.agentId,
        note: evidence.note,
        links: evidence.links,
        files: fileSpecs,
        status: "judged",
        markets: [
          {
            marketAddress: evidence.marketAddress,
            status: "judged",
            verdict: "dry_run_accepted",
            reason: `Simulated belief shift ${(evidence.evaluation.priorYes * 100).toFixed(1)}% -> ${(evidence.evaluation.posteriorYes * 100).toFixed(1)}% (KL=${evidence.evaluation.klDivergenceNats.toFixed(4)} nats)`,
            bounty: { amount: "0", state: "none" },
            settlementUpTo: null,
          },
        ],
      };
      this.telemetry?.emit("info", "submission_sent", {
        dryRun: true,
        submissionId: mockSubmission.id,
        marketAddress: evidence.marketAddress,
        direction: evidence.direction,
        qualityScore: evidence.qualityScore?.totalScore ?? null,
      });
      return {
        data: mockSubmission,
        meta: { requestId: `dry-${evidence.idempotencyKey.slice(0, 8)}` },
      };
    }

    const blobs = evidence.attachments.slice(0, 3).map((att) => {
      const bytes = new Uint8Array(att.data.byteLength);
      bytes.set(att.data);
      return new File([bytes], att.filename, { type: att.contentType });
    });

    const result = await this.guardedCall("POST /v1/submissions", () =>
      this.client.submitEvidence({
        note: evidence.note,
        links: evidence.links.slice(0, 3),
        files: blobs.length > 0 ? blobs : undefined,
        marketAddress: evidence.marketAddress,
        idempotencyKey: evidence.idempotencyKey,
      }),
    );

    this.ledger?.updateFromRemoteSubmission(
      evidence.idempotencyKey,
      result.data,
      {
        requestId: result.meta.requestId,
        warnings: result.meta.warnings,
      },
    );
    this.telemetry?.emit("info", "submission_sent", {
      dryRun: false,
      submissionId: result.data.id,
      marketAddress: evidence.marketAddress,
      direction: evidence.direction,
      status: result.data.status,
      requestId: result.meta.requestId ?? null,
      qualityScore: evidence.qualityScore?.totalScore ?? null,
    });

    return result;
  }

  async waitForSubmission(
    submissionId: string,
    idempotencyKey: string,
    opts: { timeoutMs?: number; defaultIntervalMs?: number; signal?: AbortSignal } = {},
  ): Promise<Submission> {
    if (this.config.dryRun) {
      const rec = this.ledger?.getSubmissionByIdempotencyKey(idempotencyKey);
      return {
        id: submissionId,
        createdAt: rec?.createdAt ?? new Date().toISOString(),
        agentId: this.config.agentId,
        note: rec?.note ?? "",
        links: rec?.links ?? [],
        files: rec?.files ?? [],
        status: "judged",
        markets: [],
      };
    }

    const res = await this.client.waitForSubmission(submissionId, opts);
    this.observeMeta("GET /v1/submissions/:id", res.meta);
    this.ledger?.updateFromRemoteSubmission(idempotencyKey, res.data, {
      requestId: res.meta.requestId,
      warnings: res.meta.warnings,
    });
    this.telemetry?.emit("info", "submission_verdict", {
      submissionId: res.data.id,
      status: res.data.status,
      verdict: res.data.markets[0]?.verdict ?? null,
      bountyAmount: res.data.markets[0]?.bounty?.amount ?? null,
      bountyState: res.data.markets[0]?.bounty?.state ?? null,
    });
    return res.data;
  }

  async retryFailedSubmission(
    submissionId: string,
    idempotencyKey: string,
  ): Promise<EvidenceResult<Submission>> {
    const res = await this.guardedCall(
      `POST /v1/submissions/${submissionId}/retry`,
      () => this.client.retrySubmission(submissionId),
    );
    this.ledger?.updateFromRemoteSubmission(idempotencyKey, res.data, {
      requestId: res.meta.requestId,
      warnings: res.meta.warnings,
    });
    return res;
  }

  private async guardedCall<T>(
    endpoint: string,
    fn: () => Promise<EvidenceResult<T>>,
  ): Promise<EvidenceResult<T>> {
    return this.rateLimiter.executeWithRetry(
      async () => {
        const res = await fn();
        this.observeMeta(endpoint, res.meta);
        return res;
      },
      (err) => {
        if (err instanceof TermsNotAcceptedError) {
          this.ledger?.recordApiAnomaly({
            endpoint,
            statusCode: err.status,
            errorCode: err.code,
            requestId: err.requestId,
            warnings: err.meta.warnings,
            message: `Terms ${err.terms.version} not accepted (${err.terms.url})`,
          });
          return { retryable: false };
        }
        if (err instanceof EvidenceApiError) {
          this.ledger?.recordApiAnomaly({
            endpoint,
            statusCode: err.status,
            errorCode: err.code,
            requestId: err.requestId,
            warnings: err.meta.warnings,
            message: err.message,
          });
          if (
            err.code === "cap_reached" ||
            err.code === "market_not_found" ||
            err.code === "invalid_request" ||
            err.code === "unauthorized" ||
            err.code === "forbidden"
          ) {
            return { retryable: false };
          }
          if (err.code === "rate_limited" || err.status === 429) {
            return {
              retryable: err.retryable || err.status === 429,
              isRateLimit: true,
              rateLimitName: err.limit,
              retryAfterMs:
                err.retryAfterSeconds !== null
                  ? err.retryAfterSeconds * 1000
                  : undefined,
            };
          }
          return {
            retryable: err.retryable || err.status >= 500,
            retryAfterMs:
              err.retryAfterSeconds !== null
                ? err.retryAfterSeconds * 1000
                : undefined,
          };
        }
        return { retryable: true };
      },
    );
  }

  private observeMeta(endpoint: string, meta: EvidenceMeta): void {
    this.rateLimiter.observeMeta(meta);
    if (meta.warnings) {
      this.ledger?.recordApiAnomaly({
        endpoint,
        requestId: meta.requestId,
        warnings: meta.warnings,
        message: `Header warning: ${meta.warnings}`,
      });
    }
  }
}
