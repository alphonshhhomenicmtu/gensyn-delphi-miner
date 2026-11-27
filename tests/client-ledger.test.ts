import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.js";
import { STANCE_LOCK_IN_FLIGHT_MS, SubmissionLedger } from "../src/storage/ledger.js";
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
  it("reconciles only exact live terminal keys, including rows not due for retry", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "delphi-dlq-terminal-"));
    const ledger = new SubmissionLedger(tmpDir, { inMemory: true });
    const future = "2099-01-01T00:00:00.000Z";
    const past = "2020-01-01T00:00:00.000Z";
    try {
      const marketAddress = "0xabc123";
      const rows = [
        { key: "judged", status: "judged", nextRetryAt: future, expected: "succeeded" },
        { key: "rejected", status: "rejected", nextRetryAt: past, expected: "succeeded" },
        { key: "still-queued", status: "queued", nextRetryAt: past, expected: "pending" },
        { key: "retryable-failure", status: "failed", nextRetryAt: past, expected: "pending" },
        { key: "unmatched-key", status: null, nextRetryAt: past, expected: "pending" },
        { key: "dry-run", status: "judged", dryRun: true, nextRetryAt: past, expected: "pending" },
      ] as const;
      for (const row of rows) {
        const dryRun = "dryRun" in row && row.dryRun;
        if (row.status) {
          ledger.reserveSubmissionIntent({
            idempotencyKey: row.key, marketAddress, direction: "YES",
            note: "Sample evidence", links: [], files: [],
            priorYes: 0.5, posteriorYes: 0.6, klNats: 0.02, dryRun,
          });
          ledger.updateFromRemoteSubmission(row.key, {
            id: `sub_${row.key}`, agentId: "test", createdAt: past,
            status: row.status, note: "", links: [], files: [], markets: [],
          });
        }
        ledger.enqueueDeadLetter({
          idempotencyKey: row.key, marketAddress, payloadJson: "{}", attachmentsJson: "[]",
          errorMessage: "Timed out waiting for judgment", nextRetryAt: row.nextRetryAt,
        });
      }

      ledger.reconcileTerminalDeadLetters();
      for (const row of rows) {
        expect(ledger.getDeadLetterByIdempotencyKey(row.key)).toMatchObject({
          status: row.expected, attemptCount: 1, nextRetryAt: row.nextRetryAt,
        });
      }
      expect(ledger.listDueDeadLetters().map((row) => row.idempotencyKey).sort()).toEqual([
        "dry-run", "retryable-failure", "still-queued", "unmatched-key",
      ]);
      ledger.reconcileTerminalDeadLetters();
      expect(ledger.getDeadLetterStats()).toMatchObject({ succeeded: 2, pending: 4 });
    } finally {
      ledger.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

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

  it("countSlotConsumingSubmissions counts accepted & in-flight rows while excluding duplicate, not_accepted, rejected, failed, and unmatched", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "delphi-slot-count-"));
    const ledger = new SubmissionLedger(tmpDir);
    const market = "0xslotmarket000000000000000000000000000001";

    // 1. Finalized 'duplicate' (local + remote-synced) -> MUST NOT consume slot
    ledger.reserveSubmissionIntent({
      idempotencyKey: "k-dup-local",
      marketAddress: market,
      direction: "YES",
      note: "Dup local",
      links: ["https://example.gov/dup-1"],
      files: [],
      priorYes: 0.5,
      posteriorYes: 0.65,
      klNats: 0.05,
      dryRun: false,
    });
    ledger.updateFromRemoteSubmission("k-dup-local", {
      id: "sub_dup_1",
      createdAt: "2026-11-26T00:00:00Z",
      agentId: "agent-1",
      note: "Dup local",
      links: ["https://example.gov/dup-1"],
      files: [],
      status: "judged",
      markets: [
        {
          marketAddress: market,
          status: "judged",
          verdict: "duplicate",
          reason: "Already submitted.",
          bounty: { amount: "0", state: "none" },
          settlementUpTo: null,
        },
      ],
    });
    ledger.syncRemoteSubmission({
      id: "sub_dup_remote",
      createdAt: "2026-11-26T00:01:00Z",
      agentId: "agent-1",
      note: "Dup remote",
      links: ["https://example.gov/dup-2"],
      files: [],
      status: "judged",
      markets: [
        {
          marketAddress: market,
          status: "judged",
          verdict: "duplicate",
          reason: "Duplicate.",
          bounty: { amount: "0", state: "none" },
          settlementUpTo: null,
        },
      ],
    });

    // 2. Finalized 'not_accepted' -> MUST NOT consume slot
    ledger.syncRemoteSubmission({
      id: "sub_not_acc_1",
      createdAt: "2026-11-26T00:02:00Z",
      agentId: "agent-1",
      note: "Not accepted",
      links: ["https://example.gov/na-1"],
      files: [],
      status: "judged",
      markets: [
        {
          marketAddress: market,
          status: "judged",
          verdict: "not_accepted",
          reason: "Insufficient shift.",
          bounty: { amount: "0", state: "none" },
          settlementUpTo: null,
        },
      ],
    });

    // 3. Rejected / failed / unmatched -> MUST NOT consume slot
    for (const status of ["rejected", "failed", "unmatched"] as const) {
      ledger.syncRemoteSubmission({
        id: `sub_${status}`,
        createdAt: "2026-11-26T00:03:00Z",
        agentId: "agent-1",
        note: `Status ${status}`,
        links: [`https://example.gov/${status}`],
        files: [],
        status,
        markets: [
          {
            marketAddress: market,
            status,
            verdict: null,
            reason: status,
            bounty: null,
            settlementUpTo: null,
          },
        ],
      });
    }

    expect(ledger.countSlotConsumingSubmissions({ marketAddress: market, includeDryRun: false })).toBe(0);

    // 4. In-flight (pending_send, queued, judging) + finalized 'accepted' -> MUST consume slots
    ledger.reserveSubmissionIntent({
      idempotencyKey: "k-pending-send",
      marketAddress: market,
      direction: "YES",
      note: "Pending send",
      links: ["https://example.gov/pending"],
      files: [],
      priorYes: 0.5,
      posteriorYes: 0.7,
      klNats: 0.08,
      dryRun: false,
    });
    ledger.syncRemoteSubmission({
      id: "sub_queued",
      createdAt: "2026-11-26T00:04:00Z",
      agentId: "agent-1",
      note: "Queued",
      links: ["https://example.gov/queued"],
      files: [],
      status: "queued",
      markets: [
        {
          marketAddress: market,
          status: "queued",
          verdict: null,
          reason: null,
          bounty: null,
          settlementUpTo: null,
        },
      ],
    });
    ledger.syncRemoteSubmission({
      id: "sub_judging",
      createdAt: "2026-11-26T00:05:00Z",
      agentId: "agent-1",
      note: "Judging",
      links: ["https://example.gov/judging"],
      files: [],
      status: "judging",
      markets: [
        {
          marketAddress: market,
          status: "judging",
          verdict: null,
          reason: null,
          bounty: null,
          settlementUpTo: null,
        },
      ],
    });
    ledger.syncRemoteSubmission({
      id: "sub_accepted",
      createdAt: "2026-11-26T00:06:00Z",
      agentId: "agent-1",
      note: "Accepted",
      links: ["https://example.gov/accepted"],
      files: [],
      status: "judged",
      markets: [
        {
          marketAddress: market,
          status: "judged",
          verdict: "accepted",
          reason: "Accepted.",
          bounty: { amount: "1000000", state: "held" },
          settlementUpTo: "2000000",
        },
      ],
    });

    // 5. Dry-run row counts only when includeDryRun=true
    ledger.reserveSubmissionIntent({
      idempotencyKey: "k-dry-run",
      marketAddress: market,
      direction: "YES",
      note: "Dry run",
      links: ["https://example.gov/dry"],
      files: [],
      priorYes: 0.5,
      posteriorYes: 0.7,
      klNats: 0.08,
      dryRun: true,
    });

    expect(ledger.countSlotConsumingSubmissions({ marketAddress: market, includeDryRun: false })).toBe(4);
    expect(ledger.countSlotConsumingSubmissions({ marketAddress: market, includeDryRun: true })).toBe(5);

    ledger.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("getActiveStanceForMarket ignores duplicate, irrelevant, not_accepted, unmatched, rejected, and failed rows and only locks active/accepted stances", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "delphi-active-stance-"));
    const ledger = new SubmissionLedger(tmpDir);
    const market = "0x42fdc3fb00000000000000000000000000000000";

    // Finalized 'duplicate' and 'irrelevant' on NO (exact FIDE Chess failure mode)
    for (const [id, verdict] of [
      ["sub_dup_chess", "duplicate"],
      ["sub_irr_chess", "irrelevant"],
      ["sub_na_chess", "not_accepted"],
    ] as const) {
      ledger.reserveSubmissionIntent({
        idempotencyKey: `k-${id}`,
        marketAddress: market,
        direction: "NO",
        note: `Non-accepted ${verdict}`,
        links: [`https://example.org/${id}`],
        files: [],
        priorYes: 0.52,
        posteriorYes: 0.35,
        klNats: 0.06,
        dryRun: false,
      });
      ledger.updateFromRemoteSubmission(`k-${id}`, {
        id,
        createdAt: "2026-11-26T00:00:00Z",
        agentId: "agent-1",
        note: `Non-accepted ${verdict}`,
        links: [`https://example.org/${id}`],
        files: [],
        status: "judged",
        markets: [
          {
            marketAddress: market,
            status: "judged",
            verdict,
            reason: `Verdict=${verdict}`,
            bounty: { amount: "0", state: "none" },
            settlementUpTo: null,
          },
        ],
      });
    }

    // Remote-synced 'unmatched', 'rejected', and 'failed' NO rows must also NOT lock stance
    for (const [id, status] of [
      ["rem_unmatched", "unmatched"],
      ["rem_rejected", "rejected"],
      ["rem_failed", "failed"],
    ] as const) {
      ledger.syncRemoteSubmission(
        {
          id,
          createdAt: "2026-11-26T00:01:00Z",
          agentId: "agent-1",
          note: status,
          links: [`https://example.org/${id}`],
          files: [],
          status,
          markets: [
            {
              marketAddress: market,
              status,
              verdict: null,
              reason: null,
              bounty: null,
              settlementUpTo: null,
            },
          ],
        },
        "NO",
      );
    }

    // No slot-consuming/active row exists yet -> stance MUST be null!
    expect(ledger.getActiveStanceForMarket(market, false)).toBeNull();

    // An accepted YES submission DOES establish an active stance
    ledger.reserveSubmissionIntent({
      idempotencyKey: "k-accepted-yes",
      marketAddress: market,
      direction: "YES",
      note: "Accepted YES",
      links: ["https://example.org/accepted-yes"],
      files: [],
      priorYes: 0.45,
      posteriorYes: 0.68,
      klNats: 0.09,
      dryRun: false,
    });
    ledger.updateFromRemoteSubmission("k-accepted-yes", {
      id: "sub_acc_yes",
      createdAt: "2026-11-26T00:02:00Z",
      agentId: "agent-1",
      note: "Accepted YES",
      links: ["https://example.org/accepted-yes"],
      files: [],
      status: "judged",
      markets: [
        {
          marketAddress: market,
          status: "judged",
          verdict: "accepted",
          reason: "Accepted.",
          bounty: { amount: "1000000", state: "held" },
          settlementUpTo: "2000000",
        },
      ],
    });
    expect(ledger.getActiveStanceForMarket(market, false)).toBe("YES");

    // A later finalized 'duplicate' on NO must NOT override the active YES stance
    ledger.syncRemoteSubmission(
      {
        id: "rem_dup_later",
        createdAt: "2026-11-26T00:05:00Z",
        agentId: "agent-1",
        note: "Later duplicate NO",
        links: ["https://example.org/dup-later"],
        files: [],
        status: "judged",
        markets: [
          {
            marketAddress: market,
            status: "judged",
            verdict: "duplicate",
            reason: "Duplicate.",
            bounty: { amount: "0", state: "none" },
            settlementUpTo: null,
          },
        ],
      },
      "NO",
    );
    expect(ledger.getActiveStanceForMarket(market, false)).toBe("YES");

    // In-flight queued/pending/judging rows on a fresh market DO lock active stance
    const market2 = "0x42fdc3fb00000000000000000000000000000002";
    ledger.reserveSubmissionIntent({
      idempotencyKey: "k-queued-no",
      marketAddress: market2,
      direction: "NO",
      note: "In-flight NO",
      links: ["https://example.org/inflight-no"],
      files: [],
      priorYes: 0.6,
      posteriorYes: 0.4,
      klNats: 0.08,
      dryRun: false,
    });
    expect(ledger.getActiveStanceForMarket(market2, false)).toBe("NO");

    ledger.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("does not let an orphaned pending_send older than 10 minutes lock stance", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "delphi-stale-stance-"));
    const ledger = new SubmissionLedger(tmpDir);
    const orphanMarket = "0x191257a0000000000000000000000000000000aa";
    const remoteMarket = "0xda5d046f000000000000000000000000000000bb";

    ledger.reserveSubmissionIntent({
      idempotencyKey: "k-orphan-yes",
      marketAddress: orphanMarket,
      direction: "YES",
      note: "Local intent that never received a remote id",
      links: ["https://www.admin.ch/votes"],
      files: [],
      priorYes: 0.55,
      posteriorYes: 0.7,
      klNats: 0.04,
      dryRun: false,
    });

    expect(ledger.getActiveStanceForMarket(orphanMarket, false)).toBe("YES");
    const pastWindow = Date.now() + STANCE_LOCK_IN_FLIGHT_MS + 1_000;
    expect(ledger.getActiveStanceForMarket(orphanMarket, false, pastWindow)).toBeNull();

    ledger.syncRemoteSubmission(
      {
        id: "sub_remote_queued_yes",
        createdAt: "2026-11-01T00:00:00Z",
        agentId: "agent-1",
        note: "Queued on the server days ago",
        links: ["https://datatracker.ietf.org/doc/draft-ietf-mpls-mna-ioam/ballot/"],
        files: [],
        status: "queued",
        markets: [
          {
            marketAddress: remoteMarket,
            status: "queued",
            verdict: null,
            reason: null,
            bounty: null,
            settlementUpTo: null,
          },
        ],
      },
      "YES",
    );
    expect(ledger.getActiveStanceForMarket(remoteMarket, false, pastWindow)).toBe("YES");

    ledger.syncRemoteSubmission(
      {
        id: "sub_remote_rejected_yes",
        createdAt: "2026-11-27T00:00:00Z",
        agentId: "agent-1",
        note: "Rejected remote row",
        links: ["https://example.gov/rejected"],
        files: [],
        status: "rejected",
        markets: [
          {
            marketAddress: orphanMarket,
            status: "rejected",
            verdict: "rejected",
            reason: "Rejected.",
            bounty: null,
            settlementUpTo: null,
          },
        ],
      },
      "YES",
    );
    expect(ledger.getActiveStanceForMarket(orphanMarket, false, pastWindow)).toBeNull();

    ledger.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
