import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.js";
import { SubmissionLedger } from "../src/storage/ledger.js";
import { DelphiEvidenceAdapter } from "../src/client/delphi-adapter.js";
import { AdaptiveRateLimiter } from "../src/client/rate-limiter.js";
import type { ComposedEvidence } from "../src/types.js";

const jsonRes = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

function sampleEvidence(idempotencyKey = "11111111-1111-4111-a111-111111111111"): ComposedEvidence {
  return {
    marketAddress: "0xabc123",
    marketQuestion: "Sample question?",
    direction: "YES",
    asOfDate: "2026-11-25",
    note: "As of 2026-11-25: Verified official figure.",
    links: ["https://www.federalreserve.gov/release"],
    verifiedQuotes: [],
    attachments: [],
    evaluation: {
      priorYes: 0.5,
      posteriorYes: 0.68,
      deltaP: 0.18,
      deltaLogOdds: 0.75,
      klDivergenceNats: 0.066,
      direction: "YES",
      confidence: 0.8,
      signalTier: "high",
      rationale: "Primary release supports YES.",
      analystMode: "deterministic",
      meetsThreshold: true,
    },
    sources: [],
    idempotencyKey,
  };
}

describe("DelphiEvidenceAdapter & SubmissionLedger", () => {
  it("reuses the exact persisted Idempotency-Key across transient network timeouts", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "delphi-miner-test-"));
    const ledger = new SubmissionLedger(tmpDir);
    const seenKeys: string[] = [];
    let attempt = 0;

    const mockFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      attempt += 1;
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (headers["Idempotency-Key"]) {
        seenKeys.push(headers["Idempotency-Key"]);
      }
      if (attempt === 1) {
        throw new Error("Simulated socket timeout after POST sent");
      }
      return jsonRes(
        202,
        {
          id: "sub_live_1",
          createdAt: "2026-11-25T17:10:00Z",
          agentId: "agent-alpha",
          note: "As of 2026-11-25: Verified official figure.",
          links: ["https://www.federalreserve.gov/release"],
          files: [],
          status: "queued",
          markets: [
            {
              marketAddress: "0xabc123",
              status: "queued",
              verdict: null,
              reason: null,
              bounty: null,
              settlementUpTo: null,
            },
          ],
        },
        {
          "X-Request-Id": "req-123",
          "X-Contract-Version": "1.0.0",
          "RateLimit-Limit": "30",
          "RateLimit-Remaining": "29",
          "RateLimit-Reset": "60",
        },
      );
    });

    const config = loadConfig({
      dryRun: false,
      delphiApiUrl: "https://delphi.fyi/v1",
      delphiApiKey: "secret-test-key",
      agentId: "agent-alpha",
      dataDir: tmpDir,
    });
    const limiter = new AdaptiveRateLimiter({
      minIntervalMs: 0,
      sleepFn: async () => {},
    });
    const adapter = new DelphiEvidenceAdapter({
      config,
      ledger,
      rateLimiter: limiter,
      fetchFn: mockFetch as unknown as typeof fetch,
    });

    const ev = sampleEvidence("22222222-2222-4222-a222-222222222222");
    const res = await adapter.submitEvidence(ev);
    expect(res.data.id).toBe("sub_live_1");
    expect(seenKeys).toEqual([
      "22222222-2222-4222-a222-222222222222",
      "22222222-2222-4222-a222-222222222222",
    ]);

    // Verify SQLite + JSONL ledger recorded the exact remote submission and requestId
    const stored = ledger.getSubmissionByIdempotencyKey(ev.idempotencyKey);
    expect(stored?.remoteSubmissionId).toBe("sub_live_1");
    expect(stored?.requestId).toBe("req-123");
    const jsonlContent = fs.readFileSync(path.join(tmpDir, "submissions.jsonl"), "utf8");
    expect(jsonlContent).toContain("sub_live_1");

    ledger.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("refuses to accept terms automatically unless ACCEPT_TERMS matches the server version", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "delphi-terms-test-"));
    const ledger = new SubmissionLedger(tmpDir);
    const mockFetch = vi.fn(async () =>
      jsonRes(200, { version: "v3", url: "https://delphi.fyi/pilot-terms", acceptedAt: null }),
    );
    const config = loadConfig({
      dryRun: false,
      delphiApiKey: "k",
      acceptTerms: "v2", // mismatch!
      dataDir: tmpDir,
    });
    const adapter = new DelphiEvidenceAdapter({
      config,
      ledger,
      rateLimiter: new AdaptiveRateLimiter({ minIntervalMs: 0, sleepFn: async () => {} }),
      fetchFn: mockFetch as unknown as typeof fetch,
    });

    const check = await adapter.ensureTermsAccepted();
    expect(check.accepted).toBe(false);
    expect(check.message).toContain("ACCEPT_TERMS=v3");
    expect(mockFetch).toHaveBeenCalledTimes(1);

    ledger.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("tracks 10 judged submissions across 3 distinct markets and USDC.e bounty totals accurately", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "delphi-elig-test-"));
    const ledger = new SubmissionLedger(tmpDir);

    const markets = ["0xm1", "0xm2", "0xm3"];
    for (let i = 0; i < 10; i += 1) {
      const m = markets[i % 3]!;
      const key = `k_${i}`;
      ledger.reserveSubmissionIntent({
        idempotencyKey: key,
        marketAddress: m,
        direction: "YES",
        note: `Fact ${i}`,
        links: [`https://example.gov/fact-${i}`],
        files: [],
        priorYes: 0.5,
        posteriorYes: 0.65,
        klNats: 0.05,
        dryRun: false,
      });
      ledger.updateFromRemoteSubmission(key, {
        id: `remote_${i}`,
        createdAt: "2026-11-26T00:00:00Z",
        agentId: "agent-1",
        note: `Fact ${i}`,
        links: [`https://example.gov/fact-${i}`],
        files: [],
        status: "judged",
        markets: [
          {
            marketAddress: m,
            status: "judged",
            verdict: "accepted",
            reason: "Shifted forecast.",
            bounty: { amount: "1500000", state: i < 5 ? "paid" : "held" },
            settlementUpTo: "2000000",
          },
        ],
      });
    }

    const progress = ledger.getEligibilityProgress(false);
    expect(progress.judgedSubmissions).toBe(10);
    expect(progress.distinctJudgedMarkets).toBe(3);
    expect(progress.qualifiedForPrizes).toBe(true);
    expect(progress.totalPaidUsdc).toBeCloseTo(7.5, 4);
    expect(progress.totalHeldUsdc).toBeCloseTo(7.5, 4);
    expect(progress.totalSettlementPotentialUsdc).toBeCloseTo(20, 4);

    ledger.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
