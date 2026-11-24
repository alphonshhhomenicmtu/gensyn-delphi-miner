import { describe, it, expect } from "vitest";
import {
  bernoulliKlDivergence,
  binaryEntropyNormalized,
  lmsrSensitivityNormalized,
  logOdds,
  rankMarkets,
  sigmoid,
} from "../src/engine/ranker.js";
import type { CompetitionMarket, EligibilityProgress } from "../src/types.js";

function makeMarket(overrides: Partial<CompetitionMarket>): CompetitionMarket {
  return {
    address: "0x1000000000000000000000000000000000000001",
    question: "Sample question?",
    status: "open",
    yesProbability: 0.5,
    noProbability: 0.5,
    forecasterYesProbability: null,
    evidenceCutoffAt: "2026-12-10T17:00:00Z",
    closeAt: "2026-12-10T17:00:00Z",
    createdAt: "2026-11-24T00:00:00Z",
    category: "economics",
    description: null,
    resolutionCriteria: null,
    dataSources: [],
    judgementPotRemainingUsdc: 30,
    submissionCount: 0,
    raw: {
      address: "0x1000000000000000000000000000000000000001",
      question: "Sample question?",
      status: "open",
      odds: { yes: 0.5, no: 0.5 },
      evidenceCutoffAt: "2026-12-10T17:00:00Z",
    },
    ...overrides,
  };
}

const unqualified: EligibilityProgress = {
  judgedSubmissions: 2,
  distinctJudgedMarkets: 1,
  minJudgedRequired: 10,
  minMarketsRequired: 3,
  qualifiedForPrizes: false,
  remainingSubmissionsToQualify: 8,
  remainingMarketsToQualify: 2,
  totalSubmissions: 2,
  totalHeldUsdc: 0,
  totalPaidUsdc: 0,
  totalSettlementPotentialUsdc: 0,
};

const qualified: EligibilityProgress = {
  ...unqualified,
  judgedSubmissions: 12,
  distinctJudgedMarkets: 5,
  qualifiedForPrizes: true,
  remainingSubmissionsToQualify: 0,
  remainingMarketsToQualify: 0,
};

describe("LMSR math and market ranker", () => {
  it("computes LMSR sensitivity, entropy, log-odds/sigmoid roundtrip, and KL divergence", () => {
    expect(lmsrSensitivityNormalized(0.5)).toBeCloseTo(1.0, 5);
    expect(lmsrSensitivityNormalized(0.9)).toBeCloseTo(0.36, 4);
    expect(binaryEntropyNormalized(0.5)).toBeCloseTo(1.0, 5);
    expect(binaryEntropyNormalized(0.95)).toBeLessThan(0.35);

    expect(sigmoid(logOdds(0.37))).toBeCloseTo(0.37, 6);
    expect(bernoulliKlDivergence(0.5, 0.5)).toBeCloseTo(0, 8);
    expect(bernoulliKlDivergence(0.7, 0.5)).toBeGreaterThan(0.08);
    // Contrarian surprise from 0.90 -> 0.20 yields massive KL divergence
    expect(bernoulliKlDivergence(0.2, 0.9)).toBeGreaterThan(1.0);
  });

  it("filters out closed, past-cutoff, and zero-slot markets", () => {
    const now = Date.parse("2026-11-26T00:00:00Z");
    const markets = [
      makeMarket({ address: "0xopen" }),
      makeMarket({ address: "0xclosed", status: "settled" }),
      makeMarket({ address: "0xexpired", evidenceCutoffAt: "2026-11-26T00:05:00Z" }),
      makeMarket({ address: "0xfull" }),
    ];

    const ranked = rankMarkets({
      markets,
      existingCountByMarket: new Map([["0xfull", 3]]),
      eligibility: qualified,
      minYesOdds: 0.15,
      maxYesOdds: 0.85,
      nowMs: now,
    });

    expect(ranked.map((r) => r.market.address)).toEqual(["0xopen"]);
  });

  it("prioritizes 50/50 high-pot fresh markets over extreme-odds empty-pot markets", () => {
    const now = Date.parse("2026-11-26T00:00:00Z");
    const highPotential = makeMarket({
      address: "0xbest",
      yesProbability: 0.5,
      judgementPotRemainingUsdc: 60,
      createdAt: "2026-11-25T22:00:00Z",
      submissionCount: 0,
    });
    const staleEmpty = makeMarket({
      address: "0xweak",
      yesProbability: 0.94,
      judgementPotRemainingUsdc: 0,
      createdAt: "2026-11-15T00:00:00Z",
      submissionCount: 15,
    });

    const ranked = rankMarkets({
      markets: [staleEmpty, highPotential],
      eligibility: qualified,
      minYesOdds: 0.15,
      maxYesOdds: 0.85,
      nowMs: now,
    });

    expect(ranked[0]!.market.address).toBe("0xbest");
    expect(ranked[0]!.score.total).toBeGreaterThan(ranked[1]!.score.total);
    expect(ranked[0]!.inSweetSpotBand).toBe(true);
    expect(ranked[1]!.inSweetSpotBand).toBe(false);
  });

  it("boosts uncovered markets until the 10-judged / 3-market eligibility gate is satisfied", () => {
    const now = Date.parse("2026-11-26T00:00:00Z");
    const touched = makeMarket({ address: "0xtouched", yesProbability: 0.5 });
    const untouched = makeMarket({ address: "0xuntouched", yesProbability: 0.5 });

    const ranked = rankMarkets({
      markets: [touched, untouched],
      existingCountByMarket: new Map([
        ["0xtouched", 1],
        ["0xuntouched", 0],
      ]),
      eligibility: unqualified,
      minYesOdds: 0.15,
      maxYesOdds: 0.85,
      nowMs: now,
    });

    expect(ranked[0]!.market.address).toBe("0xuntouched");
    expect(ranked[0]!.score.eligibilityBoost).toBeGreaterThan(
      ranked[1]!.score.eligibilityBoost,
    );
  });
});
