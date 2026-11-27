import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.js";
import {
  AdaptiveRateLimiter,
  DomainTokenBucketLimiter,
  ResilientHttpClient,
  parseRetryAfterHeaderMs,
} from "../src/client/rate-limiter.js";
import {
  DelphiEvidenceAdapter,
  parseRawMarketFeed,
} from "../src/client/delphi-adapter.js";
import { SubmissionLedger } from "../src/storage/ledger.js";
import { TelemetryLogger, readHeartbeat, summarizeTelemetry } from "../src/observability/telemetry.js";
import { MultiSourceHarvester } from "../src/engine/harvester.js";
import { EvidenceMiningDaemon } from "../src/engine/daemon.js";
import { verifyAndFetchSource } from "../src/engine/verifier.js";
import type { ComposedEvidence } from "../src/types.js";

const jsonRes = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

function sampleEvidence(key = "33333333-3333-4333-a333-333333333333"): ComposedEvidence {
  return {
    marketAddress: "0xdeadbeef",
    marketQuestion: "Will US Effective Federal Funds Rate stay above 2.5%?",
    direction: "YES",
    asOfDate: "2026-11-25",
    note: "As of 2026-11-25: Official FRED FEDFUNDS recorded 4.33% (+0.00pp).\nImplication (YES): Above 2.5%.",
    links: ["https://fred.stlouisfed.org/graph/fredgraph.csv?id=FEDFUNDS"],
    verifiedQuotes: [],
    attachments: [
      {
        filename: "fred-fedfunds.txt",
        contentType: "text/plain",
        data: new TextEncoder().encode("observation_date,FEDFUNDS\n2026-11-01,4.33\n"),
      },
    ],
    evaluation: {
      priorYes: 0.52,
      posteriorYes: 0.78,
      deltaP: 0.26,
      deltaLogOdds: 1.18,
      klDivergenceNats: 0.14,
      direction: "YES",
      confidence: 0.91,
      signalTier: "high",
      rationale: "Primary quantitative reading supports YES.",
      analystMode: "deterministic",
      meetsThreshold: true,
    },
    sources: [],
    idempotencyKey: key,
  };
}

describe("Chaos & resilience: 429 backoff, token buckets, circuit breaker, corrupted payloads, DLQ & SDK contract", () => {
  it("retries 429 (honoring Retry-After) and 503 with jittered backoff before succeeding", async () => {
    const slept: number[] = [];
    let calls = 0;
    let fakeNow = 1_700_000_000_000;

    const mockFetch: typeof fetch = async () => {
      calls += 1;
      if (calls === 1) {
        return new Response("too many requests", {
          status: 429,
          headers: { "Retry-After": "2" },
        });
      }
      if (calls === 2) {
        return new Response("upstream bad gateway", { status: 503 });
      }
      return jsonRes(200, { ok: true });
    };

    const http = new ResilientHttpClient({
      fetchFn: mockFetch,
      maxRetries: 3,
      baseDelayMs: 100,
      maxDelayMs: 5000,
      nowFn: () => fakeNow,
      sleepFn: async (ms) => {
        slept.push(ms);
        fakeNow += ms;
      },
      randomFn: () => 0.5,
    });

    const res = await http.fetch("https://api.binance.com/api/v3/ticker/24hr?symbol=BTCUSDT");
    expect(res.status).toBe(200);
    expect(calls).toBe(3);
    expect(slept.some((ms) => ms === 2000)).toBe(true);
    expect(parseRetryAfterHeaderMs("5")).toBe(5000);
    expect(
      parseRetryAfterHeaderMs("Tue, 24 Nov 2026 10:00:10 GMT", Date.parse("2026-11-24T10:00:00Z")),
    ).toBe(10_000);
  });

  it("enforces per-domain token buckets and opens/auto-recovers the circuit breaker on persistent failures", async () => {
    let now = 1_000_000;
    const sleeps: number[] = [];
    const limiter = new DomainTokenBucketLimiter({
      overrides: { "flaky.example": { capacity: 1, refillPerSec: 1 } },
      circuitFailureThreshold: 2,
      circuitOpenMs: 30_000,
      nowFn: () => now,
      sleepFn: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
    });

    // Token bucket pacing: first token immediate, second waits ~1000ms
    await limiter.acquire("flaky.example");
    await limiter.acquire("flaky.example");
    expect(sleeps.length).toBe(1);
    expect(sleeps[0]).toBeGreaterThanOrEqual(990);

    // Circuit breaker opens after 2 failures
    const failingHttp = new ResilientHttpClient({
      fetchFn: async () => {
        throw new Error("ECONNRESET");
      },
      domainLimiter: limiter,
      maxRetries: 0,
      nowFn: () => now,
      sleepFn: async (ms) => {
        now += ms;
      },
    });

    await expect(failingHttp.fetch("https://flaky.example/data")).rejects.toThrow("ECONNRESET");
    await expect(failingHttp.fetch("https://flaky.example/data")).rejects.toThrow("ECONNRESET");
    expect(limiter.isCircuitOpen("flaky.example")).toBe(true);

    // While circuit is open, request fails fast immediately
    await expect(failingHttp.fetch("https://flaky.example/data")).rejects.toThrow(
      "Circuit breaker open",
    );

    // After cooldown expires, circuit half-opens automatically
    now += 31_000;
    expect(limiter.isCircuitOpen("flaky.example")).toBe(false);
  });

  it("recovers cleanly from corrupted JSON, HTML-disguised-as-JSON, and caches last-good markets", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "delphi-corrupt-"));
    const ledger = new SubmissionLedger(tmpDir);
    let call = 0;

    const mockFetch: typeof fetch = async () => {
      call += 1;
      if (call === 1) {
        return jsonRes(200, {
          markets: [
            {
              address: "0x1111",
              question: "Valid market?",
              status: "open",
              odds: { yes: 0.5, no: 0.5 },
              evidenceCutoffAt: "2026-12-10T17:00:00Z",
            },
            {
              // Corrupted entry missing question should be silently dropped
              address: "0xbad",
              status: "open",
            },
          ],
        });
      }
      // Second call returns truncated/corrupted JSON -> adapter falls back to cached markets
      return new Response('{"markets":[{"address":"0x1111", "broken":', {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const config = loadConfig({
      dryRun: false,
      delphiApiKey: "k",
      competitionSiteUrl: "https://agent-competition.gensyn.ai",
      dataDir: tmpDir,
    });
    const adapter = new DelphiEvidenceAdapter({
      config,
      ledger,
      httpClient: new ResilientHttpClient({
        fetchFn: mockFetch,
        maxRetries: 0,
        sleepFn: async () => {},
      }),
      fetchFn: mockFetch,
    });

    const first = await adapter.fetchCompetitionMarkets();
    expect(first).toHaveLength(1);
    expect(first[0]!.address).toBe("0x1111");

    const fallback = await adapter.fetchCompetitionMarkets();
    expect(fallback).toHaveLength(1);
    expect(ledger.getAnomalyCount()).toBeGreaterThanOrEqual(1);

    // HTML error page disguised as HTTP 200 JSON must be rejected by verifier
    const badVerified = await verifyAndFetchSource({
      raw: {
        url: "https://api.llama.fi/v2/historicalChainTvl/Ethereum",
        title: "HTML error disguised as JSON",
        sourceCategory: "onchain_protocol",
        publishedAt: null,
      },
      questionKeywords: ["Ethereum"],
      userAgent: "TestAgent/1.1",
      timeoutMs: 3000,
      fetchFn: async () =>
        new Response("<!DOCTYPE html><html><body>502 Bad Gateway</body></html>", {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    expect(badVerified).toBeNull();
    expect(() => parseRawMarketFeed('{"unexpected": 123}')).toThrow();

    ledger.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("enqueues transient submission failures to SQLite DLQ and replays with the EXACT Idempotency-Key & attachments", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "delphi-dlq-"));
    const fixturePath = path.join(tmpDir, "markets.json");
    fs.writeFileSync(
      fixturePath,
      JSON.stringify({
        markets: [
          {
            address: "0x1111111111111111111111111111111111111111",
            question: "Will US Effective Federal Funds Rate stay above 2.5% before December 15, 2026?",
            status: "open",
            category: "economics",
            odds: { yes: 0.55, no: 0.45 },
            forecasterProbability: 0.5,
            evidenceCutoffAt: "2026-12-10T17:00:00Z",
            dataSources: ["https://fred.stlouisfed.org/graph/fredgraph.csv?id=FEDFUNDS"],
          },
        ],
      }),
    );

    const observedSubmitKeys: string[] = [];
    let postAttempts = 0;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("fredgraph.csv")) {
        return new Response("observation_date,FEDFUNDS\n2026-10-01,4.50\n2026-11-01,4.33\n", {
          status: 200,
          headers: { "content-type": "text/csv" },
        });
      }
      if (url.endsWith("/v1/terms")) {
        return jsonRes(200, { version: "v1", url: "https://delphi.fyi/terms", acceptedAt: "2026-11-25T17:00:00Z" });
      }
      if (url.endsWith("/v1/limits")) {
        return jsonRes(200, {
          submitsLeftThisHour: 10,
          hourEndsAt: "2026-11-25T18:00:00Z",
          dailyCapLeft: 50,
          dailyCapResetAt: "2026-11-26T17:00:00Z",
        });
      }
      if (url.includes("/entry-state")) {
        return jsonRes(200, {
          canSubmit: true,
          remainingOnMarket: 3,
          judgementPotRemainingBaseUnits: "40000000",
          rateLimit: { resetAt: "2026-11-25T18:00:00Z" },
        });
      }
      if (url.includes("/v1/submissions") && (!init?.method || init.method === "GET")) {
        return jsonRes(200, { items: [], nextCursor: null });
      }
      if (url.endsWith("/v1/submissions") && init?.method === "POST") {
        postAttempts += 1;
        const headers = (init.headers ?? {}) as Record<string, string>;
        if (headers["Idempotency-Key"]) {
          observedSubmitKeys.push(headers["Idempotency-Key"]);
        }
        // Fail initial attempt + SDK retries (attempts 1..2) with 503 -> lands in DLQ!
        if (postAttempts <= 2) {
          return jsonRes(503, {
            error: {
              code: "server_error",
              message: "Temporary judge cluster restart",
              retryable: true,
              retryAfterSeconds: 0,
            },
          });
        }
        // Succeed during DLQ replay!
        return jsonRes(202, {
          id: "sub_dlq_recovered_1",
          createdAt: "2026-11-25T17:05:00Z",
          agentId: "agent-dlq",
          note: "Recovered",
          links: ["https://fred.stlouisfed.org/graph/fredgraph.csv?id=FEDFUNDS"],
          files: [],
          status: "judged",
          markets: [
            {
              marketAddress: "0x1111111111111111111111111111111111111111",
              status: "judged",
              verdict: "accepted",
              reason: "Verified FRED observation shifted belief.",
              bounty: { amount: "2000000", state: "held" },
              settlementUpTo: "4000000",
            },
          ],
        });
      }
      return new Response("not found", { status: 404 });
    };

    const config = loadConfig({
      dryRun: false,
      delphiApiKey: "test-key",
      agentId: "agent-dlq",
      marketsFixturePath: fixturePath,
      dataDir: tmpDir,
      maxBackoffMs: 10_000,
    });
    const ledger = new SubmissionLedger(tmpDir);
    const telemetry = new TelemetryLogger(tmpDir, { enabled: true });
    const adapter = new DelphiEvidenceAdapter({
      config,
      ledger,
      telemetry,
      rateLimiter: new AdaptiveRateLimiter({
        minIntervalMs: 0,
        maxRetries: 1,
        sleepFn: async () => {},
        telemetry,
      }),
      httpClient: new ResilientHttpClient({
        fetchFn: mockFetch,
        maxRetries: 0,
        sleepFn: async () => {},
      }),
      fetchFn: mockFetch,
    });
    const harvester = new MultiSourceHarvester({
      userAgent: config.harvesterUserAgent,
      timeoutMs: 4000,
      maxSourcesPerMarket: 4,
      httpClient: new ResilientHttpClient({
        fetchFn: mockFetch,
        maxRetries: 0,
        sleepFn: async () => {},
      }),
    });
    const daemon = new EvidenceMiningDaemon({
      config,
      adapter,
      ledger,
      harvester,
      telemetry,
      log: () => {},
    });

    // Cycle 1: fails 503 after retries -> automatically enqueued in SQLite DLQ!
    const c1 = await daemon.runCycle();
    expect(c1.dlqEnqueued).toBe(1);
    expect(c1.actions[0]?.outcome).toBe("dlq_enqueued");
    expect(ledger.getDeadLetterStats().pending).toBe(1);

    // Make DLQ entry immediately due and drain DLQ
    const dueItem = ledger.listDueDeadLetters("2099-01-01T00:00:00Z", 5)[0]!;
    ledger.markDeadLetterStatus(dueItem.id, "pending", {
      nextRetryAt: "2020-01-01T00:00:00Z",
    });

    const drained = await daemon.drainDeadLetterQueue(5);
    expect(drained.replayed).toBe(1);
    expect(ledger.getDeadLetterStats().succeeded).toBe(1);
    expect(ledger.getDeadLetterStats().pending).toBe(0);

    // Every single POST attempt used the EXACT same deterministic Idempotency-Key!
    expect(observedSubmitKeys.length).toBeGreaterThanOrEqual(3);
    expect(new Set(observedSubmitKeys).size).toBe(1);

    // Telemetry log & heartbeat file were written cleanly
    const tSum = summarizeTelemetry(tmpDir);
    expect(tSum.dlqEnqueued).toBeGreaterThanOrEqual(1);
    expect(tSum.dlqReplayed).toBe(1);
    expect(readHeartbeat(tmpDir)).not.toBeNull();

    ledger.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it.each(["judged", "rejected"] as const)(
    "closes a poll-timeout DLQ row when remote history reports %s without replaying it",
    async (status) => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "delphi-dlq-sync-"));
      const ledger = new SubmissionLedger(tmpDir, { inMemory: true });
      try {
        const evidence = sampleEvidence();
        const submission = {
          id: "sub_poll_timeout",
          agentId: "agent-dlq",
          createdAt: "2026-11-25T17:05:00Z",
          note: evidence.note,
          links: evidence.links,
          files: [],
          markets: [],
        };
        let postAttempts = 0;
        const mockFetch = vi.fn<typeof fetch>(async (input, init) => {
          const url = String(input);
          if (url.endsWith("/v1/submissions") && init?.method === "POST") {
            postAttempts += 1;
            return jsonRes(202, { ...submission, status: postAttempts === 1 ? "queued" : status });
          }
          if (url.endsWith(`/v1/submissions/${submission.id}`)) {
            return jsonRes(200, { ...submission, status: "queued" });
          }
          if (url.includes("/v1/submissions") && (!init?.method || init.method === "GET")) {
            return jsonRes(200, { items: [{ ...submission, status }], nextCursor: null });
          }
          throw new Error(`Unexpected request: ${init?.method} ${url}`);
        });
        const config = loadConfig({ dryRun: false, delphiApiKey: "test-key", dataDir: tmpDir });
        const adapter = new DelphiEvidenceAdapter({
          config,
          ledger,
          fetchFn: mockFetch,
          rateLimiter: new AdaptiveRateLimiter({ minIntervalMs: 0, maxRetries: 0 }),
        });
        const daemon = new EvidenceMiningDaemon({
          config,
          adapter,
          ledger,
          harvester: new MultiSourceHarvester({
            userAgent: config.harvesterUserAgent,
            timeoutMs: 4_000,
            maxSourcesPerMarket: 1,
          }),
        });
        await adapter.submitEvidence(evidence);
        await expect(
          adapter.waitForSubmission(submission.id, evidence.idempotencyKey, { timeoutMs: 0 }),
        ).rejects.toThrow("Timed out waiting for submission");
        const queued = ledger.enqueueDeadLetter({
          idempotencyKey: evidence.idempotencyKey,
          marketAddress: evidence.marketAddress,
          payloadJson: JSON.stringify(evidence),
          attachmentsJson: "[]",
          errorMessage: "Timed out waiting for judgment",
          nextRetryAt: "2020-01-01T00:00:00.000Z",
        });
        expect(queued.status).toBe("pending");
        expect(await daemon.syncRemoteHistory()).toBe(1);
        expect(ledger.getSubmissionByIdempotencyKey(evidence.idempotencyKey)?.status).toBe(status);

        const afterSync = ledger.getDeadLetterByIdempotencyKey(evidence.idempotencyKey);
        mockFetch.mockClear();
        expect(await daemon.drainDeadLetterQueue(1)).toEqual({ replayed: 0, failed: 0 });
        expect(mockFetch).not.toHaveBeenCalled();
        expect(afterSync).toMatchObject({ status: "succeeded", attemptCount: queued.attemptCount });
      } finally {
        ledger.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  it("validates exact @gensyn-ai/gensyn-delphi-sdk@2.4.0 multipart FormData and header contract", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "delphi-contract-"));
    const ledger = new SubmissionLedger(tmpDir);

    let capturedHeaders: Record<string, string> = {};
    let capturedForm: FormData | null = null;

    const mockFetch: typeof fetch = async (_input, init) => {
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      capturedForm = init?.body as FormData;
      return jsonRes(202, {
        id: "sub_contract_1",
        createdAt: "2026-11-25T17:00:00Z",
        agentId: "contract-agent",
        note: "ok",
        links: [],
        files: [],
        status: "queued",
        markets: [],
      });
    };

    const config = loadConfig({
      dryRun: false,
      delphiApiUrl: "https://delphi.fyi/v1",
      delphiApiKey: "live-api-token-xyz",
      agentId: "contract-agent",
      agentHarness: "gensyn-delphi-evidence-miner/1.1",
      agentModel: "calibrated-hybrid-v2",
      dataDir: tmpDir,
    });

    const adapter = new DelphiEvidenceAdapter({
      config,
      ledger,
      rateLimiter: new AdaptiveRateLimiter({ minIntervalMs: 0, sleepFn: async () => {} }),
      fetchFn: mockFetch,
    });

    // Pass 5 attachments to prove strict max-3-files SDK enforcement
    const ev = sampleEvidence("44444444-4444-4444-a444-444444444444");
    ev.attachments = Array.from({ length: 5 }, (_, i) => ({
      filename: `artifact-${i}.txt`,
      contentType: "text/plain",
      data: new TextEncoder().encode(`content ${i}`),
    }));

    await adapter.submitEvidence(ev);

    expect(capturedHeaders["Authorization"]).toBe("Bearer live-api-token-xyz");
    expect(capturedHeaders["Accept"]).toBe("application/json");
    expect(capturedHeaders["X-Agent-Id"]).toBe("contract-agent");
    expect(capturedHeaders["X-Agent-Harness"]).toBe("gensyn-delphi-evidence-miner/1.1");
    expect(capturedHeaders["X-Agent-Model"]).toBe("calibrated-hybrid-v2");
    expect(capturedHeaders["Idempotency-Key"]).toBe("44444444-4444-4444-a444-444444444444");

    expect(capturedForm).toBeInstanceOf(FormData);
    expect(capturedForm!.get("note")).toContain("As of 2026-11-25:");
    expect(capturedForm!.getAll("links[]")).toEqual([
      "https://fred.stlouisfed.org/graph/fredgraph.csv?id=FEDFUNDS",
    ]);
    expect(capturedForm!.get("marketAddress")).toBe("0xdeadbeef");
    expect(capturedForm!.getAll("files")).toHaveLength(3);
    // Deprecated field termsAccepted MUST NOT be sent (SDK >= 2.3.0)
    expect(capturedForm!.get("termsAccepted")).toBeNull();

    ledger.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("runs multi-market evidence matching across 5 distinct domains and auto-recovers supervisor loop after transient cycle error", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "delphi-multi-"));
    const fixturePath = path.join(tmpDir, "markets.json");
    fs.writeFileSync(
      fixturePath,
      JSON.stringify({
        markets: [
          {
            address: "0x1111",
            question: "Will US Effective Federal Funds Rate stay above 2.5%?",
            status: "open",
            category: "economics",
            odds: { yes: 0.54, no: 0.46 },
            evidenceCutoffAt: "2026-12-10T17:00:00Z",
            dataSources: ["https://fred.stlouisfed.org/graph/fredgraph.csv?id=FEDFUNDS"],
          },
          {
            address: "0x2222",
            question: "Will total U.S. public debt exceed $35 trillion on Treasury Fiscal Data?",
            status: "open",
            category: "economics",
            odds: { yes: 0.52, no: 0.48 },
            evidenceCutoffAt: "2026-12-10T17:00:00Z",
            dataSources: ["https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v2/accounting/od/debt_to_penny?sort=-record_date&page[size]=5"],
          },
          {
            address: "0x3333",
            question: "Will Ethereum DeFi chain TVL exceed $40 billion on DeFiLlama?",
            status: "open",
            category: "crypto",
            odds: { yes: 0.56, no: 0.44 },
            evidenceCutoffAt: "2026-12-10T17:00:00Z",
            dataSources: ["https://api.llama.fi/v2/historicalChainTvl/Ethereum"],
          },
          {
            address: "0x4444",
            question: "Will Bitcoin spot price trade above $50,000 USD on Binance?",
            status: "open",
            category: "crypto",
            odds: { yes: 0.55, no: 0.45 },
            evidenceCutoffAt: "2026-12-10T17:00:00Z",
            dataSources: ["https://api.binance.com/api/v3/ticker/24hr?symbol=BTCUSDT"],
          },
          {
            address: "0x5555",
            question: "Will total USD stablecoin circulating supply exceed $150 billion?",
            status: "open",
            category: "crypto",
            odds: { yes: 0.58, no: 0.42 },
            evidenceCutoffAt: "2026-12-10T17:00:00Z",
            dataSources: ["https://stablecoins.llama.fi/stablecoins?includePrices=true"],
          },
        ],
      }),
    );

    const nowSec = Math.floor(Date.parse("2026-11-24T00:00:00Z") / 1000);
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("fredgraph.csv")) {
        return new Response("observation_date,FEDFUNDS\n2026-10-01,4.50\n2026-11-01,4.33\n", {
          status: 200,
          headers: { "content-type": "text/csv" },
        });
      }
      if (url.includes("debt_to_penny")) {
        return jsonRes(200, {
          data: [
            { record_date: "2026-11-20", tot_pub_debt_out_amt: "40710417158680.15" },
            { record_date: "2026-11-19", tot_pub_debt_out_amt: "40695417158680.15" },
          ],
        });
      }
      if (url.includes("historicalChainTvl/Ethereum")) {
        return jsonRes(200, [
          { date: nowSec - 86400, tvl: 60_500_000_000 },
          { date: nowSec, tvl: 62_000_000_000 },
        ]);
      }
      if (url.includes("api.binance.com")) {
        return jsonRes(200, {
          symbol: "BTCUSDT",
          lastPrice: "61250.00",
          prevClosePrice: "60000.00",
          priceChange: "1250.00",
          priceChangePercent: "2.083",
          quoteVolume: "3200000000",
          closeTime: Date.parse("2026-11-24T09:30:00Z"),
        });
      }
      if (url.includes("stablecoins.llama.fi")) {
        return jsonRes(200, {
          peggedAssets: [
            {
              symbol: "USDT",
              pegType: "peggedUSD",
              circulating: { peggedUSD: 195_000_000_000 },
              circulatingPrevDay: { peggedUSD: 194_000_000_000 },
              circulatingPrevWeek: { peggedUSD: 192_000_000_000 },
            },
          ],
        });
      }
      return new Response("not found", { status: 404 });
    };

    const config = loadConfig({
      dryRun: true,
      marketsFixturePath: fixturePath,
      dataDir: tmpDir,
      maxMarketsPerCycle: 5,
      maxSubmissionsPerCycle: 5,
      pollIntervalMs: 5_000,
    });
    const ledger = new SubmissionLedger(tmpDir);
    const telemetry = new TelemetryLogger(tmpDir, { enabled: true });
    const httpClient = new ResilientHttpClient({
      fetchFn: mockFetch,
      maxRetries: 0,
      sleepFn: async () => {},
    });
    const adapter = new DelphiEvidenceAdapter({
      config,
      ledger,
      telemetry,
      httpClient,
      fetchFn: mockFetch,
    });
    const harvester = new MultiSourceHarvester({
      userAgent: config.harvesterUserAgent,
      timeoutMs: 4000,
      maxSourcesPerMarket: 6,
      httpClient,
    });

    // Test supervisor auto-reconnect: first runCycle fails, second succeeds, then stops cleanly
    let loopCalls = 0;
    const daemon = new EvidenceMiningDaemon({
      config,
      adapter,
      ledger,
      harvester,
      telemetry,
      log: () => {},
      sleepFn: async () => {
        if (loopCalls >= 2) daemon.requestStop();
      },
    });

    const origRunCycle = daemon.runCycle.bind(daemon);
    const spyRun = vi.spyOn(daemon, "runCycle").mockImplementation(async () => {
      loopCalls += 1;
      if (loopCalls === 1) {
        throw new Error("Simulated transient DNS failure");
      }
      const rep = await origRunCycle();
      daemon.requestStop();
      return rep;
    });

    await daemon.startLoop();
    expect(spyRun).toHaveBeenCalledTimes(2);

    const hb = readHeartbeat(tmpDir);
    expect(hb?.state).toBe("stopped");
    expect(hb?.consecutiveCycleErrors).toBe(0);
    expect(hb?.lastCycleSummary?.submissionsSucceeded).toBe(5);
    expect(ledger.getSeenHashCount(true)).toBe(5);

    ledger.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
