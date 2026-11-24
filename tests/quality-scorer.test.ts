import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  computeCanonicalUrlHash,
  computeFactHash,
  computeSimHash64,
  hammingDistanceHex64,
  rankVerifiedSourcesByQuality,
  scoreEvidenceQuality,
} from "../src/engine/quality-scorer.js";
import { SubmissionLedger } from "../src/storage/ledger.js";
import { checkEvidenceDeduplication } from "../src/engine/dedup.js";
import { detectThresholdComparison } from "../src/engine/evaluator.js";
import type { VerifiedSource } from "../src/types.js";

function makeVerifiedSource(overrides: Partial<VerifiedSource>): VerifiedSource {
  return {
    originalUrl: "https://fred.stlouisfed.org/graph/fredgraph.csv?id=FEDFUNDS",
    canonicalUrl: "https://fred.stlouisfed.org/graph/fredgraph.csv?id=FEDFUNDS",
    title: "FRED Official Series FEDFUNDS",
    sourceCategory: "central_bank_macro",
    publishedAt: "2026-11-23T00:00:00Z",
    fetchedAt: "2026-11-24T09:00:00Z",
    httpStatus: 200,
    contentType: "text/csv",
    contentSha256: "a".repeat(64),
    normalizedText:
      "Official FRED series Effective Federal Funds Rate recorded 4.33% at 2026-11-23T00:00:00Z (delta -0.17pp).",
    verifiedQuotes: [
      "Official FRED series Effective Federal Funds Rate recorded 4.33% at 2026-11-23T00:00:00Z (delta -0.17pp).",
    ],
    structuredMetrics: [
      {
        label: "Effective Federal Funds Rate",
        value: "4.33%",
        numericValue: 4.33,
        previousValue: 4.5,
        delta: -0.17,
        deltaPercent: -3.78,
        unit: "%",
        date: "2026-11-23",
        observedAtUtc: "2026-11-23T00:00:00Z",
      },
    ],
    authorityScore: 0.97,
    relevanceScore: 0.9,
    judgeFetchability: {
      fetchable: true,
      httpStatus: 200,
      contentType: "text/csv",
      visibleTextLength: 140,
      isPdf: false,
      blockedReason: null,
      needsExcerptAndAttachment: true,
    },
    attachmentCandidate: {
      filename: "fred-fedfunds.txt",
      contentType: "text/plain",
      data: new TextEncoder().encode("2026-11-23,4.33"),
    },
    ...overrides,
  };
}

describe("Evidence Quality & Novelty Scorer + Persisted Seen-Hashes Ledger", () => {
  it("ranks fresh authoritative numeric-delta sources well above stale vague prose", () => {
    const nowMs = Date.parse("2026-11-24T10:00:00Z");
    const highSignal = makeVerifiedSource({});
    const weakBlog = makeVerifiedSource({
      originalUrl: "https://random-blog.example/post",
      canonicalUrl: "https://random-blog.example/post",
      title: "Opinion commentary on rates",
      sourceCategory: "primary_news",
      publishedAt: "2025-11-01T00:00:00Z",
      contentSha256: "b".repeat(64),
      normalizedText: "Analysts generally believe interest rates could move either way eventually.",
      verifiedQuotes: [],
      structuredMetrics: [],
      authorityScore: 0.55,
      relevanceScore: 0.35,
      judgeFetchability: {
        fetchable: false,
        httpStatus: 200,
        contentType: "text/html",
        visibleTextLength: 75,
        isPdf: false,
        blockedReason: "blocked",
        needsExcerptAndAttachment: true,
      },
      attachmentCandidate: null,
    });

    const ranked = rankVerifiedSourcesByQuality(
      [weakBlog, highSignal],
      "0xmarket1",
      [],
      nowMs,
    );

    expect(ranked[0]!.canonicalUrl).toContain("fred.stlouisfed.org");
    expect(ranked[0]!.qualityScore!.totalScore).toBeGreaterThan(0.85);
    expect(ranked[1]!.qualityScore!.totalScore).toBeLessThan(0.45);
  });

  it("persists seen evidence hashes across SQLite + JSONL restarts and blocks exact & SimHash duplicates", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "delphi-seen-hashes-"));
    const note =
      "As of 2026-11-24: U.S. Treasury Debt to the Penny recorded total public debt outstanding of $40.710 trillion (+15.00B USD vs 2026-11-19).";
    const url =
      "https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v2/accounting/od/debt_to_penny?sort=-record_date&page[size]=5";
    const metrics = [
      {
        label: "Total US Public Debt Outstanding",
        value: "$40.710 trillion",
        numericValue: 40_710_000_000_000,
        unit: "USD",
        date: "2026-11-24",
      },
    ];
    const sha = "c".repeat(64);
    const urlHash = computeCanonicalUrlHash(url);
    const factHash = computeFactHash(note, metrics, "2026-11-24T00:00:00Z");
    const simhash = computeSimHash64(note);

    // Write with ledger instance 1, close, then reopen fresh ledger instance 2 (simulating restart)
    const ledger1 = new SubmissionLedger(tmpDir);
    ledger1.recordSeenEvidenceHash({
      marketAddress: "0xdebt",
      contentSha256: sha,
      canonicalUrlHash: urlHash,
      factHash,
      simhash64: simhash,
      canonicalUrl: url,
      direction: "YES",
      qualityScore: 0.92,
      dryRun: false,
    });
    ledger1.close();

    // Verify JSONL mirror exists on disk
    const jsonlRaw = fs.readFileSync(path.join(tmpDir, "seen-hashes.jsonl"), "utf8");
    expect(jsonlRaw).toContain(sha);
    expect(jsonlRaw).toContain(simhash);

    const ledger2 = new SubmissionLedger(tmpDir);
    const seen = ledger2.listSeenEvidenceHashes({ marketAddress: "0xdebt", includeDryRun: false });
    expect(seen).toHaveLength(1);

    // 1. Exact SHA-256 duplicate flagged by quality scorer
    const qDup = scoreEvidenceQuality({
      marketAddress: "0xdebt",
      noteOrText: note,
      canonicalUrl: "https://mirror.example/different-url",
      contentSha256: sha,
      publishedAt: "2026-11-24T00:00:00Z",
      fetchedAt: "2026-11-24T10:00:00Z",
      authorityScore: 0.98,
      relevanceScore: 0.9,
      structuredMetrics: metrics,
      verifiedQuotes: [note],
      judgeFetchable: true,
      hasAttachment: true,
      seenHashes: seen,
    });
    expect(qDup.isDuplicateHash).toBe(true);
    expect(qDup.noveltyScore).toBe(0);
    expect(qDup.totalScore).toBeLessThan(0.15);

    // 2. Near-duplicate phrasing with different URL caught by seen-hashes SimHash / factHash in dedup
    const rephrasedNote =
      "As of 2026-11-24: U.S. Treasury Debt to the Penny recorded total public debt outstanding at $40.710 trillion (+15.00B USD vs 2026-11-19).";
    expect(hammingDistanceHex64(simhash, computeSimHash64(rephrasedNote))).toBeLessThanOrEqual(4);

    const dedupRes = await checkEvidenceDeduplication({
      candidateNote: rephrasedNote,
      candidateLinks: ["https://another-mirror.example/treasury"],
      candidateDirection: "YES",
      existingEvidence: [],
      activeMarketStance: "YES",
      similarityThreshold: 0.62,
      blockOpposingStance: true,
      seenHashes: seen,
      candidateMetrics: metrics,
      candidatePublishedAt: "2026-11-24T00:00:00Z",
    });
    expect(dedupRes.isDuplicate).toBe(true);
    expect(["seen_hash", "simhash_near_duplicate"]).toContain(dedupRes.method);

    // 3. Genuinely novel update with different figures & date passes cleanly
    const novelNote =
      "As of 2026-12-03: Congressional Budget Office released December deficit projection revising FY2027 outlays upward by $220 billion.";
    expect(hammingDistanceHex64(simhash, computeSimHash64(novelNote))).toBeGreaterThan(10);

    const novelRes = await checkEvidenceDeduplication({
      candidateNote: novelNote,
      candidateLinks: ["https://www.cbo.gov/publication/99999"],
      candidateDirection: "YES",
      existingEvidence: [],
      activeMarketStance: "YES",
      similarityThreshold: 0.62,
      blockOpposingStance: true,
      seenHashes: seen,
    });
    expect(novelRes.isDuplicate).toBe(false);

    ledger2.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("prevents Polymarket implied probability (%) from hijacking macro interest-rate threshold comparisons", () => {
    const pmSource = makeVerifiedSource({
      canonicalUrl: "https://gamma-api.polymarket.com/markets?slug=some-treasury-market",
      sourceCategory: "prediction_market",
      structuredMetrics: [
        {
          label: "Polymarket Implied Probability (some-treasury-market)",
          value: "18.5%",
          numericValue: 18.5,
          unit: "%",
          date: "2026-11-24",
        },
      ],
    });
    const fredSource = makeVerifiedSource({
      canonicalUrl: "https://fred.stlouisfed.org/graph/fredgraph.csv?id=DGS10",
      structuredMetrics: [
        {
          label: "10-Year US Treasury Constant Maturity Yield",
          value: "4.12%",
          numericValue: 4.12,
          unit: "%",
          date: "2026-11-21",
        },
      ],
    });

    const cmp = detectThresholdComparison(
      "Will the 10-Year US Treasury Constant Maturity yield remain above 3.0%?",
      [pmSource, fredSource],
    );
    expect(cmp).not.toBeNull();
    expect(cmp!.metricLabel).toContain("Treasury");
    expect(cmp!.observed).toBeCloseTo(4.12, 2);
  });
});
