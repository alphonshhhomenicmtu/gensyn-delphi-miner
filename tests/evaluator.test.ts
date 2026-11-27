import { describe, it, expect } from "vitest";
import { loadConfig } from "../src/config.js";
import {
  buildDeterministicIdempotencyKey,
  detectThresholdComparison,
  evaluateAndComposeEvidence,
  evaluateDeterministicBeliefShift,
  sampleContainsCue,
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

  it("honors verified fresh (<24h) breaking-catalyst estimates on foreign/primary_news while failing closed on stale/weak/counter evidence", () => {
    const config = loadConfig({ dryRun: true, llmProvider: "none" });
    const nowMs = Date.parse("2026-11-26T09:00:00.000Z");
    const freshPublishedAt = "2026-11-26T08:45:49.000Z";
    const stalePublishedAt = "2026-11-25T07:00:00.000Z";

    const franceMarket: CompetitionMarket = {
      ...sampleMarket,
      address: "0x10f7f232cf20f579ef3929d699e49e8ffd4c1e94",
      question: "Will France invoke Article 49.3 on the 2027 PLFSS between Nov 28 and Dec 11, 2026?",
      yesProbability: 0.418946,
      noProbability: 0.581054,
      forecasterYesProbability: 0.418946,
      category: "votes_government",
      dataSources: [],
    };

    const frenchPrimaryNews: VerifiedSource = {
      originalUrl: "https://lcp.fr/actualites/info-lcp-plfss-cmp",
      canonicalUrl: "https://lcp.fr/actualites/info-lcp-plfss-cmp",
      title: "INFO LCP - Budget de la Secu: echec de la reunion de conciliation",
      sourceCategory: "primary_news",
      publishedAt: freshPublishedAt,
      fetchedAt: "2026-11-26T08:49:42.000Z",
      httpStatus: 200,
      contentType: "text/html",
      contentSha256: "b".repeat(64),
      normalizedText:
        "Pas d'accord entre deputes et senateurs sur le projet de loi de financement de la Securite sociale (PLFSS) pour l'annee prochaine. La commission mixte paritaire n'a pas permis de trouver un compromis.",
      verifiedQuotes: [
        "Pas d'accord entre deputes et senateurs sur le projet de loi de financement de la Securite sociale (PLFSS) pour l'annee prochaine.",
      ],
      structuredMetrics: [
        {
          label: "PLFSS 2027 joint committee outcome",
          value: "no agreement",
          unit: "qualitative",
          date: "2026-11-26",
          observedAtUtc: freshPublishedAt,
        },
      ],
      authorityScore: 0.72,
      relevanceScore: 1,
      judgeFetchability: {
        fetchable: true,
        httpStatus: 200,
        contentType: "text/html",
        visibleTextLength: 210,
        isPdf: false,
        blockedReason: null,
        needsExcerptAndAttachment: false,
      },
      attachmentCandidate: null,
    };

    // Baseline without scoutCatalyst reproduces the ~0.0461 / KL 0.0043 heuristic under-weighting
    const baselineOnly = evaluateDeterministicBeliefShift({
      market: franceMarket,
      sources: [frenchPrimaryNews],
      minKlNats: config.minExpectedKlNats,
      minProbShift: config.minProbabilityShift,
      minYesOdds: config.minYesOdds,
      maxYesOdds: config.maxYesOdds,
    });
    expect(baselineOnly.meetsThreshold).toBe(false);
    expect(Math.abs(baselineOnly.deltaP)).toBeLessThan(0.05);
    expect(baselineOnly.klDivergenceNats).toBeLessThan(0.015);

    // Fresh (<24h), HTTP 200 + SHA-256 verified, and explicit estimate (|dP|>=0.08, kl>=0.015) clears gate
    const honored = evaluateDeterministicBeliefShift({
      market: franceMarket,
      sources: [frenchPrimaryNews],
      minKlNats: config.minExpectedKlNats,
      minProbShift: config.minProbabilityShift,
      minYesOdds: config.minYesOdds,
      maxYesOdds: config.maxYesOdds,
      scoutCatalyst: {
        proposedDirection: "YES",
        priorYes: 0.418946,
        posteriorYes: 0.51,
        deltaP: 0.091,
        klNats: 0.0168,
        publishedAt: freshPublishedAt,
        nowMs,
      },
    });
    expect(honored.meetsThreshold).toBe(true);
    expect(honored.direction).toBe("YES");
    expect(honored.deltaP).toBeGreaterThanOrEqual(0.08);
    expect(honored.klDivergenceNats).toBeGreaterThanOrEqual(0.015);

    // Negative controls: stale >= 24h, non-200 HTTP, weak estimate, spoofed out-of-band KL, counter-cues
    const staleEval = evaluateDeterministicBeliefShift({
      market: franceMarket,
      sources: [{ ...frenchPrimaryNews, publishedAt: stalePublishedAt }],
      minKlNats: config.minExpectedKlNats,
      minProbShift: config.minProbabilityShift,
      minYesOdds: config.minYesOdds,
      maxYesOdds: config.maxYesOdds,
      scoutCatalyst: {
        proposedDirection: "YES",
        priorYes: 0.418946,
        posteriorYes: 0.51,
        deltaP: 0.091,
        klNats: 0.0168,
        publishedAt: stalePublishedAt,
        nowMs,
      },
    });
    expect(staleEval.meetsThreshold).toBe(false);

    const non200Eval = evaluateDeterministicBeliefShift({
      market: franceMarket,
      sources: [{ ...frenchPrimaryNews, httpStatus: 403 }],
      minKlNats: config.minExpectedKlNats,
      minProbShift: config.minProbabilityShift,
      minYesOdds: config.minYesOdds,
      maxYesOdds: config.maxYesOdds,
      scoutCatalyst: {
        proposedDirection: "YES",
        priorYes: 0.418946,
        posteriorYes: 0.51,
        deltaP: 0.091,
        klNats: 0.0168,
        publishedAt: freshPublishedAt,
        nowMs,
      },
    });
    expect(non200Eval.meetsThreshold).toBe(false);

    const weakEstimateEval = evaluateDeterministicBeliefShift({
      market: franceMarket,
      sources: [frenchPrimaryNews],
      minKlNats: config.minExpectedKlNats,
      minProbShift: config.minProbabilityShift,
      minYesOdds: config.minYesOdds,
      maxYesOdds: config.maxYesOdds,
      scoutCatalyst: {
        proposedDirection: "YES",
        priorYes: 0.418946,
        posteriorYes: 0.48,
        deltaP: 0.061,
        klNats: 0.0168,
        publishedAt: freshPublishedAt,
        nowMs,
      },
    });
    expect(weakEstimateEval.meetsThreshold).toBe(false);

    const spoofedOutOfBandEval = evaluateDeterministicBeliefShift({
      market: { ...franceMarket, yesProbability: 0.9, forecasterYesProbability: 0.9 },
      sources: [frenchPrimaryNews],
      minKlNats: config.minExpectedKlNats,
      minProbShift: config.minProbabilityShift,
      minYesOdds: config.minYesOdds,
      maxYesOdds: config.maxYesOdds,
      scoutCatalyst: {
        proposedDirection: "NO",
        priorYes: 0.9,
        posteriorYes: 0.82,
        deltaP: -0.08,
        klNats: 0.05, // true kl(0.82, 0.90) = 0.0295 < 0.0375 out-of-band
        publishedAt: freshPublishedAt,
        nowMs,
      },
    });
    expect(spoofedOutOfBandEval.meetsThreshold).toBe(false);

    const counterCueEval = evaluateDeterministicBeliefShift({
      market: franceMarket,
      sources: [
        {
          ...frenchPrimaryNews,
          title: "Proposal rejected, denied, and cancelled after failed vote",
          normalizedText:
            "The parliament committee proposal was rejected, denied, postponed, and cancelled outright.",
        },
      ],
      minKlNats: config.minExpectedKlNats,
      minProbShift: config.minProbabilityShift,
      minYesOdds: config.minYesOdds,
      maxYesOdds: config.maxYesOdds,
      scoutCatalyst: {
        proposedDirection: "YES",
        priorYes: 0.418946,
        posteriorYes: 0.51,
        deltaP: 0.091,
        klNats: 0.0168,
        publishedAt: freshPublishedAt,
        nowMs,
      },
    });
    expect(counterCueEval.direction).toBe("NO");
  });

  it("matches YES/NO cues on word boundaries so consecutive does not count as cut", () => {
    expect(sampleContainsCue("three consecutive games", "cut")).toBe(false);
    expect(sampleContainsCue("compass heading", "pass")).toBe(false);
    expect(sampleContainsCue("compass heading", "passed")).toBe(false);
    expect(sampleContainsCue("a rate cut arrived", "cut")).toBe(true);
    expect(sampleContainsCue("officials cut the rate", "cut")).toBe(true);
    expect(sampleContainsCue("the rate held steady overnight", "held steady")).toBe(true);
    expect(sampleContainsCue("they held a steady lead", "held steady")).toBe(false);

    const stanceMarket: CompetitionMarket = {
      ...sampleMarket,
      question: "Will the board change its policy stance before the year ends?",
      yesProbability: 0.5,
      noProbability: 0.5,
      forecasterYesProbability: 0.5,
    };
    const cueOnly = (text: string): VerifiedSource => ({
      ...sampleSource,
      title: "Desk note",
      normalizedText: text,
      verifiedQuotes: [text],
      structuredMetrics: [],
    });
    const shift = (text: string) =>
      evaluateDeterministicBeliefShift({
        market: stanceMarket,
        sources: [cueOnly(text)],
        minKlNats: 0.015,
        minProbShift: 0.05,
        minYesOdds: 0.15,
        maxYesOdds: 0.85,
      });

    const consecutive = shift("Players contested three consecutive games on the rest day.");
    expect(consecutive.direction).not.toBe("YES");
    expect(consecutive.deltaLogOdds).toBe(0);

    const rateCut = shift("The board delivered a rate cut at the meeting.");
    expect(rateCut.direction).toBe("YES");
    expect(rateCut.deltaP).toBeGreaterThan(0);

    const bareCut = shift("Ministers cut the levy after the vote.");
    expect(bareCut.direction).toBe("YES");
    expect(bareCut.deltaP).toBeGreaterThan(0);
  });
});

describe("Unicode threshold operators ≥ / ≤", () => {
  function countSource(label: string, value: string, numericValue: number, unit: string): VerifiedSource {
    const sentence = `${label} stood at ${value} on 2026-11-24.`;
    return {
      ...sampleSource,
      title: label,
      normalizedText: sentence,
      verifiedQuotes: [sentence],
      structuredMetrics: [
        { label, value, numericValue, unit, date: "2026-11-24" },
      ],
      authorityScore: 0.9,
      relevanceScore: 0.8,
    };
  }

  function market(question: string): CompetitionMarket {
    return { ...sampleMarket, question, raw: { ...sampleMarket.raw, question } };
  }

  const evalOpts = {
    minKlNats: 0.015,
    minProbShift: 0.05,
    minYesOdds: 0.15,
    maxYesOdds: 0.85,
  };

  it("parses Wikipedia ≥7,275,500 and ONS ≥0.1% / ≤0.1% including ASCII >= <=", () => {
    const wiki = detectThresholdComparison(
      "Will English Wikipedia have ≥7,275,500 articles by 30 November 2026?",
      [countSource("English Wikipedia articles", "7,410,200", 7_410_200, "count")],
    );
    expect(wiki).not.toBeNull();
    expect(wiki!.operator).toBe("above");
    expect(wiki!.threshold).toBe(7_275_500);
    expect(wiki!.observed).toBe(7_410_200);
    expect(wiki!.supportsYes).toBe(true);

    const onsYes = detectThresholdComparison(
      "Will ONS monthly GDP growth be ≥0.1% in October 2026?",
      [countSource("ONS monthly GDP", "0.40%", 0.4, "%")],
    );
    expect(onsYes).not.toBeNull();
    expect(onsYes!.operator).toBe("above");
    expect(onsYes!.threshold).toBeCloseTo(0.1);
    expect(onsYes!.unit).toBe("%");
    expect(onsYes!.supportsYes).toBe(true);

    const onsNo = detectThresholdComparison(
      "Will ONS monthly GDP growth be ≤0.1% in October 2026?",
      [countSource("ONS monthly GDP", "0.40%", 0.4, "%")],
    );
    expect(onsNo).not.toBeNull();
    expect(onsNo!.operator).toBe("below");
    expect(onsNo!.supportsYes).toBe(false);

    const ascii = detectThresholdComparison(
      "Will English Wikipedia have >=7,275,500 articles?",
      [countSource("English Wikipedia articles", "7,410,200", 7_410_200, "count")],
    );
    expect(ascii!.operator).toBe("above");
    expect(ascii!.threshold).toBe(7_275_500);

    const asciiBelow = detectThresholdComparison(
      "Will ONS monthly GDP growth be <=0.1%?",
      [countSource("ONS monthly GDP", "0.40%", 0.4, "%")],
    );
    expect(asciiBelow!.operator).toBe("below");
    expect(asciiBelow!.supportsYes).toBe(false);
  });

  it("keeps KL more than 2x the cue-only path when the only operator is Unicode ≥", () => {
    const source = countSource("ONS monthly GDP", "0.40%", 0.4, "%");
    const withSymbol = evaluateDeterministicBeliefShift({
      market: market("Will ONS monthly GDP growth be ≥0.1% in October 2026?"),
      sources: [source],
      ...evalOpts,
    });
    const withoutSymbol = evaluateDeterministicBeliefShift({
      market: market("Will ONS monthly GDP growth print in October 2026?"),
      sources: [source],
      ...evalOpts,
    });
    expect(withSymbol.direction).toBe("YES");
    expect(withSymbol.klDivergenceNats).toBeGreaterThan(withoutSymbol.klDivergenceNats * 2);
    expect(withSymbol.rationale).toContain("market threshold");
  });
});
