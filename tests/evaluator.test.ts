import { describe, it, expect } from "vitest";
import { loadConfig } from "../src/config.js";
import {
  buildDeterministicIdempotencyKey,
  detectThresholdComparison,
  evaluateAndComposeEvidence,
  evaluateDeterministicBeliefShift,
} from "../src/engine/evaluator.js";
import type { CompetitionMarket, VerifiedSource } from "../src/types.js";

const sampleMarket: CompetitionMarket = {
  address: "0x2222222222222222222222222222222222222222",
  question: "Will Ethereum DeFi chain TVL exceed $40 billion on DeFiLlama before December 15, 2026?",
  status: "open",
  yesProbability: 0.55,
  noProbability: 0.45,
  forecasterYesProbability: 0.52,
  evidenceCutoffAt: "2026-12-09T17:00:00Z",
  closeAt: "2026-12-15T00:00:00Z",
  createdAt: "2026-11-24T00:00:00Z",
  category: "crypto",
  description: null,
  resolutionCriteria: null,
  dataSources: ["https://api.llama.fi/v2/historicalChainTvl/Ethereum"],
  judgementPotRemainingUsdc: 35,
  submissionCount: 0,
  raw: {
    address: "0x2222222222222222222222222222222222222222",
    question: "Will Ethereum DeFi chain TVL exceed $40 billion on DeFiLlama before December 15, 2026?",
    status: "open",
    odds: { yes: 0.55, no: 0.45 },
    evidenceCutoffAt: "2026-12-09T17:00:00Z",
  },
};

const sampleSource: VerifiedSource = {
  originalUrl: "https://api.llama.fi/v2/historicalChainTvl/Ethereum",
  canonicalUrl: "https://api.llama.fi/v2/historicalChainTvl/Ethereum",
  title: "DeFiLlama Historical Chain TVL: Ethereum",
  sourceCategory: "onchain_protocol",
  publishedAt: "2026-11-24",
  fetchedAt: "2026-11-24T02:00:00Z",
  httpStatus: 200,
  contentType: "application/json",
  contentSha256: "a".repeat(64),
  normalizedText:
    "DeFiLlama reports Ethereum chain TVL at $61.40 billion ($61,400,000,000) as of 2026-11-24.",
  verifiedQuotes: [
    "DeFiLlama reports Ethereum chain TVL at $61.40 billion ($61,400,000,000) as of 2026-11-24.",
  ],
  structuredMetrics: [
    {
      label: "Ethereum TVL",
      value: "$61.40 billion",
      numericValue: 61_400_000_000,
      unit: "USD",
      date: "2026-11-24",
    },
  ],
  authorityScore: 0.91,
  relevanceScore: 0.85,
  judgeFetchability: {
    fetchable: true,
    httpStatus: 200,
    contentType: "application/json",
    visibleTextLength: 92,
    isPdf: false,
    blockedReason: null,
    needsExcerptAndAttachment: true,
  },
  attachmentCandidate: {
    filename: "ethereum-tvl.txt",
    contentType: "text/plain",
    data: new TextEncoder().encode("Ethereum TVL: $61.40B on 2026-11-24"),
  },
};

describe("Calibrated LMSR belief-shift evaluator & structured evidence composer", () => {
  it("detects quantitative threshold comparisons accurately", () => {
    const cmp = detectThresholdComparison(sampleMarket.question, [sampleSource]);
    expect(cmp).not.toBeNull();
    expect(cmp!.operator).toBe("above");
    expect(cmp!.supportsYes).toBe(true);
    expect(cmp!.threshold).toBe(40_000_000_000);
  });

  it("computes positive calibrated YES shift and high KL divergence", () => {
    const ev = evaluateDeterministicBeliefShift({
      market: sampleMarket,
      sources: [sampleSource],
      minKlNats: 0.015,
      minProbShift: 0.05,
      minYesOdds: 0.15,
      maxYesOdds: 0.85,
    });
    expect(ev.direction).toBe("YES");
    expect(ev.posteriorYes).toBeGreaterThan(ev.priorYes + 0.1);
    expect(ev.klDivergenceNats).toBeGreaterThan(0.05);
    expect(ev.meetsThreshold).toBe(true);
  });

  it("composes dated note with verified verbatim quotes, canonical links, attachment, and deterministic Idempotency-Key", async () => {
    const config = loadConfig({ dryRun: true, llmProvider: "none" });
    const composed = await evaluateAndComposeEvidence({
      config,
      market: sampleMarket,
      sources: [sampleSource],
    });
    expect(composed).not.toBeNull();
    expect(composed!.note).toContain("As of 2026-11-24:");
    expect(composed!.note).toContain("Verbatim quote (api.llama.fi):");
    expect(composed!.links).toEqual(["https://api.llama.fi/v2/historicalChainTvl/Ethereum"]);
    expect(composed!.attachments).toHaveLength(1);
    expect(composed!.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);

    // Deterministic key matches across crashes/retries
    const repeatKey = buildDeterministicIdempotencyKey({
      marketAddress: sampleMarket.address,
      links: composed!.links,
      asOfDate: composed!.asOfDate,
      direction: composed!.direction,
    });
    expect(repeatKey).toBe(composed!.idempotencyKey);
  });

  it("strips hallucinated URLs and hallucinated quotes returned by an LLM analyst", async () => {
    const config = loadConfig({
      dryRun: true,
      llmProvider: "openai",
      llmApiKey: "test-key",
    });

    const hallucinatingFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  direction: "YES",
                  posteriorYes: 0.78,
                  confidence: 0.85,
                  summaryFact: "On 2026-11-24 Ethereum TVL stood at $61.40 billion.",
                  rationale: "Significantly exceeds the $40B threshold.",
                  selectedUrls: [
                    "https://api.llama.fi/v2/historicalChainTvl/Ethereum",
                    "https://fake-hallucinated-source.example/made-up",
                  ],
                  selectedQuotes: [
                    {
                      quote: "This quote was completely invented by the LLM and is not in the source.",
                      sourceUrl: "https://api.llama.fi/v2/historicalChainTvl/Ethereum",
                    },
                    {
                      quote: "DeFiLlama reports Ethereum chain TVL at $61.40 billion ($61,400,000,000) as of 2026-11-24.",
                      sourceUrl: "https://api.llama.fi/v2/historicalChainTvl/Ethereum",
                    },
                  ],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const composed = await evaluateAndComposeEvidence({
      config,
      market: sampleMarket,
      sources: [sampleSource],
      fetchFn: hallucinatingFetch,
    });

    expect(composed).not.toBeNull();
    expect(composed!.links).toEqual(["https://api.llama.fi/v2/historicalChainTvl/Ethereum"]);
    expect(composed!.verifiedQuotes).toHaveLength(1);
    expect(composed!.verifiedQuotes[0]!.quote).toContain("$61.40 billion");
  });
});
