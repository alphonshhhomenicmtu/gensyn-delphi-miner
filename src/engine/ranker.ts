import type { EntryState } from "@gensyn-ai/gensyn-delphi-sdk";
import type {
  CompetitionMarket,
  EligibilityProgress,
  EvidenceDirection,
  PriorityScoreBreakdown,
  RankedMarket,
} from "../types.js";

const CLAMP_EPS = 1e-4;

export function clampProb(p: number): number {
  return Math.min(1 - CLAMP_EPS, Math.max(CLAMP_EPS, p));
}

/** Log-odds logit(p) = ln(p / (1 - p)). */
export function logOdds(p: number): number {
  const c = clampProb(p);
  return Math.log(c / (1 - c));
}

/** Inverse logit sigmoid(l) = 1 / (1 + e^-l). */
export function sigmoid(l: number): number {
  if (l >= 0) {
    const z = Math.exp(-l);
    return 1 / (1 + z);
  }
  const z = Math.exp(l);
  return z / (1 + z);
}

/**
 * LMSR binary probability sensitivity dp/d(log-odds) = p(1 - p),
 * normalized to [0, 1] by multiplying by 4 (peaks at 1.0 when p = 0.5).
 */
export function lmsrSensitivityNormalized(p: number): number {
  const c = clampProb(p);
  return 4 * c * (1 - c);
}

/** Binary Shannon entropy in bits, normalized to [0, 1] (peaks at p = 0.5). */
export function binaryEntropyNormalized(p: number): number {
  const c = clampProb(p);
  const h = -(c * Math.log2(c) + (1 - c) * Math.log2(1 - c));
  return Math.min(1, Math.max(0, h));
}

/**
 * Bernoulli KL divergence D_KL(pPosterior || pPrior) in nats.
 * Directly corresponds to the expected logarithmic scoring rule gain
 * from shifting the forecaster from pPrior to pPosterior.
 */
export function bernoulliKlDivergence(pPosterior: number, pPrior: number): number {
  const q = clampProb(pPrior);
  const p = clampProb(pPosterior);
  return p * Math.log(p / q) + (1 - p) * Math.log((1 - p) / (1 - q));
}

export interface RankMarketsInput {
  markets: CompetitionMarket[];
  entryStates?: Map<string, EntryState>;
  existingCountByMarket?: Map<string, number>;
  activeStanceByMarket?: Map<string, EvidenceDirection | null>;
  firstSeenByMarket?: Map<string, string | null>;
  eligibility: EligibilityProgress;
  minYesOdds: number;
  maxYesOdds: number;
  nowMs?: number;
  cutoffBufferMs?: number;
  allowExtremeOddsForContrarian?: boolean;
}

export function rankMarkets(input: RankMarketsInput): RankedMarket[] {
  const nowMs = input.nowMs ?? Date.now();
  const cutoffBufferMs = input.cutoffBufferMs ?? 15 * 60_000;
  const allowExtreme = input.allowExtremeOddsForContrarian ?? true;

  const ranked: RankedMarket[] = [];

  for (const market of input.markets) {
    if (market.status !== "open") continue;

    const cutoffMs = Date.parse(market.evidenceCutoffAt);
    if (!Number.isFinite(cutoffMs) || cutoffMs <= nowMs + cutoffBufferMs) {
      continue;
    }

    const addr = market.address.toLowerCase();
    const entryState = input.entryStates?.get(addr) ?? null;
    if (entryState) {
      if (!entryState.canSubmit || entryState.restricted || entryState.remainingOnMarket <= 0) {
        continue;
      }
    }

    const existingCount = input.existingCountByMarket?.get(addr) ?? 0;
    const remainingSlots = entryState
      ? entryState.remainingOnMarket
      : Math.max(0, 3 - existingCount);
    if (remainingSlots <= 0) continue;

    // Prefer forecaster probability when exposed (as confirmed in DoraHacks FAQ), fallback to market odds.
    const baselineYes = market.forecasterYesProbability ?? market.yesProbability;
    const inSweetSpot =
      baselineYes >= input.minYesOdds && baselineYes <= input.maxYesOdds;
    if (!inSweetSpot && !allowExtreme) continue;

    const lmsrSens = lmsrSensitivityNormalized(baselineYes);
    const entropy = binaryEntropyNormalized(baselineYes);

    // Judgement pot score: markets with non-empty judgement pot pay 24h USDC.e rewards + settlement.
    let potUsdc = market.judgementPotRemainingUsdc;
    if (entryState && /^\d+$/.test(entryState.judgementPotRemainingBaseUnits)) {
      potUsdc = Number(BigInt(entryState.judgementPotRemainingBaseUnits)) / 1e6;
    }
    let potScore = 0.55;
    if (potUsdc !== null) {
      if (potUsdc <= 0) {
        potScore = 0.1; // pot_empty pays $0 judgment reward (settlement still possible)
      } else {
        // Log-scaled curve: $5 -> ~0.55, $25 -> ~0.82, $100+ -> ~1.0
        potScore = Math.min(1, Math.log10(1 + potUsdc) / 2.0);
      }
    }

    // Freshness score: brand-new drops have minimal competitor saturation.
    const refCreated =
      market.createdAt ?? input.firstSeenByMarket?.get(addr) ?? null;
    let freshnessScore = 0.5;
    if (refCreated) {
      const ageHours = Math.max(0, (nowMs - Date.parse(refCreated)) / 3_600_000);
      if (Number.isFinite(ageHours)) {
        freshnessScore = Math.exp(-ageHours / 48); // 1.0 when brand new, ~0.37 at 48h
      }
    }

    // Time-to-cutoff urgency: peak between 2h and 72h remaining.
    const hoursToCutoff = (cutoffMs - nowMs) / 3_600_000;
    let urgencyScore: number;
    if (hoursToCutoff < 2) {
      urgencyScore = 0.85;
    } else if (hoursToCutoff <= 72) {
      urgencyScore = 1.0 - ((hoursToCutoff - 2) / 70) * 0.25;
    } else {
      urgencyScore = Math.max(0.3, 0.75 * Math.exp(-(hoursToCutoff - 72) / 240));
    }

    // Under-covered score: favor markets with fewer total & local submissions.
    let coverageScore = remainingSlots / 3;
    if (market.submissionCount !== null) {
      coverageScore =
        0.5 * coverageScore + 0.5 * (1 / (1 + market.submissionCount / 3));
    }

    // Eligibility gate boost: aggressively diversify across >=3 markets and >=10 judged subs.
    let eligibilityBoost = 0;
    if (!input.eligibility.qualifiedForPrizes) {
      if (input.eligibility.remainingMarketsToQualify > 0 && existingCount === 0) {
        eligibilityBoost = 0.35;
      } else if (input.eligibility.remainingSubmissionsToQualify > 0) {
        eligibilityBoost = existingCount === 0 ? 0.2 : 0.1;
      }
    }

    // Penalize extreme-odds markets unless contrarian override triggers during evaluation.
    const bandMultiplier = inSweetSpot ? 1.0 : 0.45;
    const rawTotal =
      (0.30 * lmsrSens +
        0.15 * entropy +
        0.20 * potScore +
        0.15 * freshnessScore +
        0.10 * urgencyScore +
        0.10 * coverageScore) *
        bandMultiplier +
      eligibilityBoost;

    const score: PriorityScoreBreakdown = {
      lmsrSensitivity: round4(lmsrSens),
      entropyScore: round4(entropy),
      potScore: round4(potScore),
      freshnessScore: round4(freshnessScore),
      urgencyScore: round4(urgencyScore),
      coverageScore: round4(coverageScore),
      eligibilityBoost: round4(eligibilityBoost),
      total: round4(rawTotal),
    };

    ranked.push({
      market,
      entryState,
      remainingSlots,
      existingSubmissionsCount: existingCount,
      activeStance: input.activeStanceByMarket?.get(addr) ?? null,
      inSweetSpotBand: inSweetSpot,
      score,
    });
  }

  ranked.sort((a, b) => b.score.total - a.score.total);
  return ranked;
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}
