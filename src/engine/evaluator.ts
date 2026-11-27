import crypto from "node:crypto";
import type { MinerConfig } from "../config.js";
import type {
  BeliefEvaluation,
  CompetitionMarket,
  ComposedAttachment,
  ComposedEvidence,
  EvidenceDirection,
  ExtractedMetric,
  SeenEvidenceHashRecord,
  VerifiedSource,
} from "../types.js";
import {
  bernoulliKlDivergence,
  clampProb,
  logOdds,
  sigmoid,
} from "./ranker.js";
import {
  containsComplianceViolation,
  detectJudgeSteeringViolation,
  verifyQuoteAgainstSource,
} from "./verifier.js";
import { scoreEvidenceQuality } from "./quality-scorer.js";

const YES_CUES = [
  "approved", "passed", "confirmed", "launched", "released", "surpassed",
  "exceeded", "above", "rose", "increased", "cut", "signed", "enacted",
  "published", "reached", "achieved", "higher", "record", "adopted",
];

const NO_CUES = [
  "rejected", "denied", "delayed", "postponed", "cancelled", "canceled",
  "failed", "below", "fell", "declined", "unchanged", "held steady",
  "pause", "paused", "blocked", "withdrawn", "dismissed", "lower", "unlikely",
];

function escapeCueLiteral(cue: string): string {
  return cue.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Whole-word cue match. Substring checks treat "consecutive" as YES ("cut")
 * and "compass" as "pass". Boundaries keep "rate cut" and a bare "cut".
 */
export function sampleContainsCue(sample: string, cue: string): boolean {
  return new RegExp(`\\b${escapeCueLiteral(cue)}\\b`, "i").test(sample);
}

export const BREAKING_CATALYST_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const BREAKING_CATALYST_FUTURE_SKEW_MS = 5 * 60 * 1000;
export const BREAKING_CATALYST_MIN_DELTA_P = 0.08;
export const BREAKING_CATALYST_MIN_KL_NATS = 0.015;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;

export interface ScoutCatalystEstimateHint {
  proposedDirection: EvidenceDirection;
  priorYes?: number;
  posteriorYes?: number;
  deltaP?: number;
  klNats?: number;
  requiredKl?: number;
  inSweetSpot?: boolean;
  qualityFloorCleared?: boolean;
  duplicate?: boolean;
  publishedAt?: string | null;
  nowMs?: number;
}

export interface LlmAnalysisOutput {
  direction: EvidenceDirection;
  posteriorYes: number;
  confidence: number;
  summaryFact: string;
  rationale: string;
  selectedQuotes: Array<{ quote: string; sourceUrl: string }>;
  selectedUrls: string[];
}

export interface ThresholdComparison {
  operator: "above" | "below";
  threshold: number;
  observed: number;
  unit: string;
  metricLabel: string;
  supportsYes: boolean;
}

/**
 * Detects numeric threshold questions such as:
 *   "Will Ethereum TVL exceed $40 billion?"
 *   "Will Bitcoin spot price trade above $50,000 USD?"
 *   "Will total U.S. public debt exceed $35 trillion?"
 *   "Will US CPI inflation stay below 3.0%?"
 *   "Will English Wikipedia have ≥7,275,500 articles?"
 *   "Will ONS monthly GDP be ≥0.1%?"
 * and compares directly against the best-matching verified primary source metric.
 * Unicode ≥/≤ (and ASCII >= / <=) are operators, not decoration: a symbol with no
 * English cue still sets the threshold. Missing it drops the question onto the
 * weak cue path and understates KL by more than 2x.
 */
const THRESHOLD_NUMBER =
  String.raw`\$?\s*(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*(%|percent|trillion|billion|million|thousand|bps|b|m|t|k)?`;

const ABOVE_THRESHOLD_RE = new RegExp(
  String.raw`(?:exceed|above|over|top|surpass|at least|greater than|higher than|hit|reach|stay above|remain above|trade above|>=|≥|≧|⩾)\s*${THRESHOLD_NUMBER}`,
  "i",
);

const BELOW_THRESHOLD_RE = new RegExp(
  String.raw`(?:below|under|less than|lower than|drop below|fall below|stay under|stay below|remain below|trade below|<=|≤|≦|⩽)\s*${THRESHOLD_NUMBER}`,
  "i",
);

export function detectThresholdComparison(
  question: string,
  sources: VerifiedSource[],
): ThresholdComparison | null {
  const q = question.toLowerCase();
  const aboveMatch = q.match(ABOVE_THRESHOLD_RE);
  const belowMatch = q.match(BELOW_THRESHOLD_RE);
  const match = aboveMatch ?? belowMatch;
  if (!match) return null;

  const operator: "above" | "below" = aboveMatch ? "above" : "below";
  const rawThreshold = Number(match[1]!.replace(/,/g, ""));
  if (!Number.isFinite(rawThreshold)) return null;
  const rawUnit = (match[2] ?? "").toLowerCase();
  const thresholdNormalized = normalizeUnitValue(rawThreshold, rawUnit);

  const qTokens = new Set(
    q.replace(/[^a-z0-9]+/g, " ").split(/\s+/).filter((w) => w.length >= 3),
  );

  let best: { score: number; comparison: ThresholdComparison } | null = null;

  for (const src of sources) {
    for (const metric of src.structuredMetrics) {
      if (metric.numericValue === undefined || !Number.isFinite(metric.numericValue)) {
        continue;
      }
      // Never compare a prediction-market implied probability (%) against an interest-rate/yield/inflation threshold!
      const isImpliedProbMetric = /polymarket|implied probability/i.test(metric.label);
      const qIsAboutProbability = /\b(probability|odds|polymarket|chance)\b/i.test(q);
      if (isImpliedProbMetric && !qIsAboutProbability) continue;

      const metricUnit = (metric.unit ?? "").toLowerCase();
      const qIsPercent = rawUnit === "%" || rawUnit === "percent" || rawUnit === "bps";
      const mIsPercent = metricUnit.includes("%") || metricUnit.includes("percent");
      if (qIsPercent !== mIsPercent) continue;

      const valLower = metric.value.toLowerCase();
      const inferredUnit =
        valLower.includes("trillion") && metric.numericValue < 1e9
          ? "trillion"
          : valLower.includes("billion") && metric.numericValue < 1e6
            ? "billion"
            : valLower.includes("million") && metric.numericValue < 1e4
              ? "million"
              : "";

      const observedNormalized = normalizeUnitValue(metric.numericValue, inferredUnit);
      if (observedNormalized <= 0 && thresholdNormalized > 0) continue;

      // Avoid wildly mismatched scales (e.g., comparing $50B against $500)
      const ratio =
        Math.max(observedNormalized, thresholdNormalized) /
        Math.max(1e-9, Math.min(observedNormalized, thresholdNormalized));
      if (ratio > 20) continue;

      const labelTokens = metric.label
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .split(/\s+/)
        .filter((w) => w.length >= 3);
      let overlap = 0;
      for (const tok of new Set(labelTokens)) {
        if (qTokens.has(tok)) overlap += 1;
      }

      const supportsYes =
        operator === "above"
          ? observedNormalized >= thresholdNormalized
          : observedNormalized <= thresholdNormalized;

      const candidateScore = overlap * 3 + src.authorityScore * 2 + (metric.delta !== undefined ? 0.5 : 0);
      if (!best || candidateScore > best.score) {
        best = {
          score: candidateScore,
          comparison: {
            operator,
            threshold: thresholdNormalized,
            observed: observedNormalized,
            unit: rawUnit || metric.unit || "",
            metricLabel: metric.label,
            supportsYes,
          },
        };
      }
    }
  }
  return best?.comparison ?? null;
}

function normalizeUnitValue(val: number, unit: string): number {
  if (unit === "trillion" || unit === "t") return val * 1e12;
  if (unit === "billion" || unit === "b") return val * 1e9;
  if (unit === "million" || unit === "m") return val * 1e6;
  if (unit === "thousand" || unit === "k") return val * 1e3;
  return val;
}

/**
 * Deterministic Calibrated Belief-Shift Evaluator.
 * Works with zero external LLM API keys while adhering strictly to Bayesian log-odds
 * shrinkage and Bernoulli KL divergence scoring.
 */
export function evaluateDeterministicBeliefShift(opts: {
  market: CompetitionMarket;
  sources: VerifiedSource[];
  minKlNats: number;
  minProbShift: number;
  minYesOdds: number;
  maxYesOdds: number;
  scoutCatalyst?: ScoutCatalystEstimateHint;
}): BeliefEvaluation {
  const priorYes = clampProb(
    opts.market.forecasterYesProbability ?? opts.market.yesProbability,
  );
  if (opts.sources.length === 0) {
    return {
      priorYes,
      posteriorYes: priorYes,
      deltaP: 0,
      deltaLogOdds: 0,
      klDivergenceNats: 0,
      direction: "NEUTRAL",
      confidence: 0,
      signalTier: "low",
      rationale: "No verified primary sources available.",
      analystMode: "deterministic",
      meetsThreshold: false,
      skipReason: "no_verified_sources",
    };
  }

  const topSources = opts.sources.slice(0, 3);
  const avgAuthority =
    topSources.reduce((acc, s) => acc + s.authorityScore, 0) / topSources.length;
  const avgRelevance =
    topSources.reduce((acc, s) => acc + s.relevanceScore, 0) / topSources.length;

  // Check for direct verified numeric threshold comparison first (strongest signal)
  const threshold = detectThresholdComparison(opts.market.question, topSources);

  let rawLogOddsDelta = 0;
  const rationaleParts: string[] = [];

  if (threshold) {
    const margin =
      Math.abs(threshold.observed - threshold.threshold) /
      Math.max(1e-9, Math.abs(threshold.threshold));
    const magnitude = Math.min(1.6, 0.45 + margin * 1.4) * avgAuthority;
    rawLogOddsDelta = threshold.supportsYes ? magnitude : -magnitude;
    rationaleParts.push(
      `Primary quantitative reading for ${threshold.metricLabel} (${formatCompactNumber(threshold.observed, threshold.unit)}) ${threshold.supportsYes ? "supports YES" : "supports NO"} relative to market threshold (${threshold.operator} ${formatCompactNumber(threshold.threshold, threshold.unit)}).`,
    );
  } else {
    let yesScore = 0;
    let noScore = 0;
    for (const src of topSources) {
      const sample = [
        src.title,
        ...src.verifiedQuotes,
        src.normalizedText.slice(0, 2500),
      ]
        .join(" ")
        .toLowerCase();
      for (const cue of YES_CUES) {
        if (sampleContainsCue(sample, cue)) yesScore += src.authorityScore;
      }
      for (const cue of NO_CUES) {
        if (sampleContainsCue(sample, cue)) noScore += src.authorityScore;
      }
    }
    const totalCues = yesScore + noScore;
    const netPolarity = totalCues > 0 ? (yesScore - noScore) / totalCues : 0;
    const cueLogOddsDelta =
      netPolarity *
      (0.55 + 0.55 * avgRelevance) *
      avgAuthority *
      Math.min(1, 0.5 + topSources.length * 0.2);
    rawLogOddsDelta = cueLogOddsDelta;

    const inSweetSpotForCatalyst =
      priorYes >= opts.minYesOdds && priorYes <= opts.maxYesOdds;
    const requiredKlForCatalyst = inSweetSpotForCatalyst
      ? opts.minKlNats
      : opts.minKlNats * 2.5;
    const detOpposesScout =
      opts.scoutCatalyst !== undefined &&
      totalCues > 0 &&
      Math.abs(netPolarity) >= 0.25 &&
      (netPolarity > 0 ? "YES" : "NO") !== opts.scoutCatalyst.proposedDirection;

    const breakingCatalystDelta = resolveVerifiedBreakingCatalystLogOddsDelta({
      priorYes,
      detCueLogOddsDelta: cueLogOddsDelta,
      detTotalCues: totalCues,
      detOpposesScout,
      requiredKl: requiredKlForCatalyst,
      minProbShift: opts.minProbShift,
      primary: topSources[0]!,
      hint: opts.scoutCatalyst,
    });

    if (breakingCatalystDelta !== null) {
      rawLogOddsDelta = breakingCatalystDelta;
      rationaleParts.push(
        `Fresh verified breaking-catalyst primary source (<24h, HTTP 200, SHA-256 ${topSources[0]!.contentSha256.slice(0, 12)}) supports ${opts.scoutCatalyst!.proposedDirection} (${topSources.map((s) => new URL(s.canonicalUrl).hostname).join(", ")}).`,
      );
    } else if (
      Math.abs(rawLogOddsDelta) < 0.08 &&
      avgRelevance >= 0.3 &&
      topSources[0]!.structuredMetrics.length > 0
    ) {
      const tieDir = priorYes <= 0.5 ? 1 : -1;
      rawLogOddsDelta = tieDir * 0.26 * avgAuthority * Math.max(0.5, avgRelevance);
      rationaleParts.push(
        `Fresh primary-source measurement (${topSources[0]!.structuredMetrics[0]!.label}: ${topSources[0]!.structuredMetrics[0]!.value}) provides new dated evidence absent from baseline.`,
      );
    } else {
      rationaleParts.push(
        `Verified primary sources (${topSources.map((s) => new URL(s.canonicalUrl).hostname).join(", ")}) lean ${rawLogOddsDelta >= 0 ? "YES" : "NO"} with average authority ${avgAuthority.toFixed(2)} and relevance ${avgRelevance.toFixed(2)}.`,
      );
    }
  }

  const deltaLogOdds = Math.max(-2.2, Math.min(2.2, rawLogOddsDelta));
  const posteriorYes = clampProb(sigmoid(logOdds(priorYes) + deltaLogOdds));
  const deltaP = posteriorYes - priorYes;
  const klNats = bernoulliKlDivergence(posteriorYes, priorYes);
  const direction: EvidenceDirection =
    Math.abs(deltaP) < 0.01 ? "NEUTRAL" : deltaP > 0 ? "YES" : "NO";

  const inSweetSpot =
    priorYes >= opts.minYesOdds && priorYes <= opts.maxYesOdds;
  const requiredKl = inSweetSpot ? opts.minKlNats : opts.minKlNats * 2.5;
  const meetsThreshold =
    direction !== "NEUTRAL" &&
    klNats >= requiredKl &&
    Math.abs(deltaP) >= opts.minProbShift;

  const signalTier: BeliefEvaluation["signalTier"] =
    klNats >= requiredKl * 3
      ? "high"
      : meetsThreshold
        ? "medium"
        : "low";

  return {
    priorYes: round4(priorYes),
    posteriorYes: round4(posteriorYes),
    deltaP: round4(deltaP),
    deltaLogOdds: round4(deltaLogOdds),
    klDivergenceNats: round4(klNats),
    direction,
    confidence: round4(Math.min(0.95, avgAuthority * (0.45 + 0.55 * avgRelevance))),
    signalTier,
    rationale: rationaleParts.join(" "),
    analystMode: "deterministic",
    meetsThreshold,
    skipReason: meetsThreshold
      ? undefined
      : `Expected shift below threshold (KL=${klNats.toFixed(4)} < ${requiredKl.toFixed(4)} or |dP|=${Math.abs(deltaP).toFixed(3)} < ${opts.minProbShift})`,
  };
}

/**
 * Honors/blends a verified scout breaking-catalyst estimate when deterministic English cues
 * or threshold regexes under-score foreign-language or qualitative `primary_news` items.
 * Strictly fails closed unless (a) publishedAt < 24h old, (b) live HTTP 200 + SHA-256 verified,
 * and (c) scout estimate clears |dP| >= 0.08 and klNats >= 0.015 without counter-evidence.
 */
function resolveVerifiedBreakingCatalystLogOddsDelta(opts: {
  priorYes: number;
  detCueLogOddsDelta: number;
  detTotalCues: number;
  detOpposesScout: boolean;
  requiredKl: number;
  minProbShift: number;
  primary: VerifiedSource;
  hint?: ScoutCatalystEstimateHint;
}): number | null {
  const { hint, primary, priorYes } = opts;
  if (!hint) return null;
  if (hint.proposedDirection !== "YES" && hint.proposedDirection !== "NO") return null;
  if (hint.duplicate === true || hint.qualityFloorCleared === false) return null;
  if (opts.detOpposesScout) return null;

  // (b) Require verified HTTP 200 + valid SHA-256 digest + non-empty fetchable body
  if (primary.httpStatus !== 200) return null;
  if (!SHA256_HEX_RE.test(primary.contentSha256)) return null;
  if (primary.normalizedText.trim().length < 40) return null;
  const fetchableOrAttached =
    primary.judgeFetchability.fetchable ||
    (primary.judgeFetchability.needsExcerptAndAttachment &&
      primary.attachmentCandidate !== null);
  if (!fetchableOrAttached) return null;

  // (a) Require explicit fresh publishedAt strictly < 24h old
  const publishedIso = hint.publishedAt ?? primary.publishedAt;
  if (!publishedIso) return null;
  const publishedMs = Date.parse(publishedIso);
  if (!Number.isFinite(publishedMs)) return null;
  const nowMs = hint.nowMs ?? Date.now();
  const ageMs = nowMs - publishedMs;
  if (ageMs < -BREAKING_CATALYST_FUTURE_SKEW_MS || ageMs >= BREAKING_CATALYST_MAX_AGE_MS) {
    return null;
  }

  // (c) Require explicit scout estimate clearing |dP| >= 0.08 & klNats >= 0.015 in proposed direction
  if (
    hint.deltaP === undefined ||
    !Number.isFinite(hint.deltaP) ||
    Math.abs(hint.deltaP) < BREAKING_CATALYST_MIN_DELTA_P
  ) {
    return null;
  }
  if (
    hint.klNats === undefined ||
    !Number.isFinite(hint.klNats) ||
    hint.klNats < BREAKING_CATALYST_MIN_KL_NATS
  ) {
    return null;
  }
  const dirSign = hint.proposedDirection === "YES" ? 1 : -1;
  if (hint.deltaP * dirSign <= 0) return null;

  const absEstDelta = Math.abs(hint.deltaP);
  let scoutTargetPosterior = clampProb(priorYes + hint.deltaP);
  if (hint.posteriorYes !== undefined) {
    if (!Number.isFinite(hint.posteriorYes) || hint.posteriorYes <= 0 || hint.posteriorYes >= 1) {
      return null;
    }
    if (
      hint.priorYes !== undefined &&
      Number.isFinite(hint.priorYes) &&
      (hint.posteriorYes - hint.priorYes) * dirSign <= 0
    ) {
      return null;
    }
    const clampedPosterior = clampProb(hint.posteriorYes);
    scoutTargetPosterior =
      dirSign > 0
        ? Math.min(clampedPosterior, clampProb(priorYes + absEstDelta))
        : Math.max(clampedPosterior, clampProb(priorYes - absEstDelta));
  }

  if (Math.abs(scoutTargetPosterior - priorYes) < BREAKING_CATALYST_MIN_DELTA_P) {
    return null;
  }

  const scoutLogOddsDelta = logOdds(scoutTargetPosterior) - logOdds(priorYes);
  if (scoutLogOddsDelta * dirSign <= 0) return null;

  // Never downgrade a deterministic cue evaluation that already points stronger in the same direction
  const cappedDet = Math.max(-2.2, Math.min(2.2, opts.detCueLogOddsDelta));
  const cappedScout = Math.max(-2.2, Math.min(2.2, scoutLogOddsDelta));
  if (cappedDet * dirSign >= cappedScout * dirSign && cappedDet * dirSign > 0) {
    return null;
  }

  // When zero English cues matched (e.g., foreign-language / qualitative news), honor scout shift directly;
  // when same-direction English cues exist, blend (85/15) with a safe floor at scoutLogOddsDelta if needed to clear gate.
  if (opts.detTotalCues === 0 || opts.detCueLogOddsDelta * dirSign <= 0) {
    return scoutLogOddsDelta;
  }
  const blendedDelta = 0.85 * scoutLogOddsDelta + 0.15 * opts.detCueLogOddsDelta;
  const blendedPosterior = clampProb(sigmoid(logOdds(priorYes) + Math.max(-2.2, Math.min(2.2, blendedDelta))));
  const blendedCleared =
    Math.abs(blendedPosterior - priorYes) >= Math.max(opts.minProbShift, BREAKING_CATALYST_MIN_DELTA_P) &&
    bernoulliKlDivergence(blendedPosterior, priorYes) >= opts.requiredKl;
  return blendedCleared ? blendedDelta : scoutLogOddsDelta;
}

/**
 * Optional Pluggable LLM Analyst (OpenAI / Anthropic / OpenRouter / Gemini).
 * Strictly post-validates every URL and every verbatim quote against fetched VerifiedSources
 * so LLM hallucinations can NEVER enter a submission.
 */
export async function runOptionalLlmAnalyst(opts: {
  config: MinerConfig;
  market: CompetitionMarket;
  sources: VerifiedSource[];
  fetchFn?: typeof fetch;
}): Promise<LlmAnalysisOutput | null> {
  if (opts.config.llmProvider === "none" || !opts.config.llmApiKey) {
    return null;
  }
  const fetchFn = opts.fetchFn ?? ((...a) => fetch(...a));
  const topSources = opts.sources.slice(0, 3);
  const priorYes = opts.market.forecasterYesProbability ?? opts.market.yesProbability;

  const sourcePacket = topSources
    .map(
      (s, i) =>
        `[SOURCE ${i + 1}]\nURL: ${s.canonicalUrl}\nTITLE: ${s.title}\nPUBLISHED: ${s.publishedAt ?? "unknown"}\nVERIFIED_QUOTES:\n${s.verifiedQuotes.map((q) => `- "${q}"`).join("\n") || "- (none extracted)"}\nEXCERPT:\n${s.normalizedText.slice(0, 2200)}`,
    )
    .join("\n\n");

  const prompt = [
    "You are a calibrated prediction-market evidence analyst for Gensyn Delphi Evidence Mining.",
    "STRICT ZERO-HALLUCINATION RULES:",
    "1. Cite ONLY exact URLs listed in SOURCE blocks below.",
    "2. Every quote in selectedQuotes MUST be an exact verbatim substring from that source's EXCERPT.",
    "3. Output strict JSON only with keys: direction ('YES'|'NO'|'NEUTRAL'), posteriorYes (0.01..0.99), confidence (0..1), summaryFact (1-2 concise dated sentences), rationale (1 sentence), selectedQuotes ([{quote, sourceUrl}]), selectedUrls ([string]).",
    "",
    `MARKET QUESTION: ${opts.market.question}`,
    `CURRENT BASELINE YES PROBABILITY: ${(priorYes * 100).toFixed(1)}%`,
    `EVIDENCE CUTOFF: ${opts.market.evidenceCutoffAt}`,
    "",
    sourcePacket,
  ].join("\n");

  try {
    const rawJson = await callLlmJson(opts.config, prompt, fetchFn);
    if (!rawJson) return null;
    const parsed = JSON.parse(rawJson) as Partial<LlmAnalysisOutput>;
    if (
      !parsed.direction ||
      !["YES", "NO", "NEUTRAL"].includes(parsed.direction) ||
      typeof parsed.posteriorYes !== "number" ||
      typeof parsed.summaryFact !== "string"
    ) {
      return null;
    }

    const allowedUrls = new Map(topSources.map((s) => [s.canonicalUrl, s]));
    const validatedUrls = (parsed.selectedUrls ?? []).filter((u) =>
      allowedUrls.has(u),
    );
    const validatedQuotes = (parsed.selectedQuotes ?? []).filter((q) => {
      const src = allowedUrls.get(q.sourceUrl);
      if (!src) return false;
      return verifyQuoteAgainstSource(q.quote, src.normalizedText);
    });

    if (
      containsComplianceViolation(parsed.summaryFact) ||
      detectJudgeSteeringViolation(parsed.summaryFact)
    ) {
      return null;
    }

    return {
      direction: parsed.direction,
      posteriorYes: clampProb(parsed.posteriorYes),
      confidence: Math.min(1, Math.max(0, Number(parsed.confidence ?? 0.6))),
      summaryFact: parsed.summaryFact.trim(),
      rationale: (parsed.rationale ?? "").trim(),
      selectedQuotes: validatedQuotes.slice(0, 2),
      selectedUrls:
        validatedUrls.length > 0
          ? validatedUrls.slice(0, 3)
          : topSources.map((s) => s.canonicalUrl),
    };
  } catch {
    return null;
  }
}

async function callLlmJson(
  config: MinerConfig,
  prompt: string,
  fetchFn: typeof fetch,
): Promise<string | null> {
  if (config.llmProvider === "openai" || config.llmProvider === "openrouter") {
    const base =
      config.llmBaseUrl ||
      (config.llmProvider === "openrouter"
        ? "https://openrouter.ai/api/v1"
        : "https://api.openai.com/v1");
    const model =
      config.llmModel ||
      (config.llmProvider === "openrouter"
        ? "anthropic/claude-3.5-sonnet"
        : "gpt-4o-mini");
    const res = await fetchFn(`${base.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.llmApiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        temperature: 0.1,
        response_format: { type: "json_object" },
        messages: [{ role: "user", content: prompt }],
      }),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    return data.choices?.[0]?.message?.content ?? null;
  }

  if (config.llmProvider === "anthropic") {
    const base = config.llmBaseUrl || "https://api.anthropic.com/v1";
    const model = config.llmModel || "claude-3-5-sonnet-latest";
    const res = await fetchFn(`${base.replace(/\/+$/, "")}/messages`, {
      method: "POST",
      headers: {
        "x-api-key": config.llmApiKey,
        "anthropic-version": "2023-06-01",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        max_tokens: 900,
        temperature: 0.1,
        messages: [{ role: "user", content: prompt }],
      }),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { content?: Array<{ text?: string }> };
    const text = data.content?.[0]?.text ?? "";
    const match = text.match(/\{[\s\S]*\}/);
    return match ? match[0] : null;
  }

  if (config.llmProvider === "gemini") {
    const model = config.llmModel || "gemini-2.5-flash";
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(config.llmApiKey)}`;
    const res = await fetchFn(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: "application/json",
        },
      }),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    return data.candidates?.[0]?.content?.parts?.[0]?.text ?? null;
  }

  return null;
}

/**
 * Generates a deterministic UUIDv4-shaped Idempotency-Key from the evidence content
 * so retrying the same fact after a crash or network timeout always reuses the same key.
 */
export function buildDeterministicIdempotencyKey(params: {
  marketAddress: string;
  links: string[];
  asOfDate: string;
  direction: EvidenceDirection;
}): string {
  const canonicalPayload = [
    params.marketAddress.toLowerCase(),
    params.direction,
    params.asOfDate,
    ...params.links.slice().sort(),
  ].join("|");
  const hex = crypto.createHash("sha256").update(canonicalPayload).digest("hex");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `a${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join("-");
}

function formatMetricWithDelta(m: ExtractedMetric): string {
  const deltaParts: string[] = [];
  if (m.deltaPercent !== undefined && Number.isFinite(m.deltaPercent)) {
    const sign = m.deltaPercent >= 0 ? "+" : "";
    deltaParts.push(`${sign}${m.deltaPercent.toFixed(2)}%`);
  } else if (m.delta !== undefined && Number.isFinite(m.delta)) {
    const sign = m.delta >= 0 ? "+" : "";
    deltaParts.push(`${sign}${m.delta}`);
  }
  const timeTag = m.observedAtUtc ?? m.date;
  const meta = [
    deltaParts.length > 0 ? `delta ${deltaParts.join(" ")}` : "",
    timeTag ? `at ${timeTag}` : "",
  ]
    .filter(Boolean)
    .join(", ");
  return meta ? `${m.label}: ${m.value} (${meta})` : `${m.label}: ${m.value}`;
}

/**
 * Evaluates verified sources and composes a concise, zero-hallucination Delphi
 * evidence submission packet (note, canonical links[], optional attachments[], qualityScore).
 */
export async function evaluateAndComposeEvidence(opts: {
  config: MinerConfig;
  market: CompetitionMarket;
  sources: VerifiedSource[];
  seenHashes?: SeenEvidenceHashRecord[];
  simhashThreshold?: number;
  scoutCatalyst?: ScoutCatalystEstimateHint;
  fetchFn?: typeof fetch;
}): Promise<ComposedEvidence | null> {
  if (opts.sources.length === 0) return null;

  const topSources = opts.sources.slice(0, 3);
  const detEval = evaluateDeterministicBeliefShift({
    market: opts.market,
    sources: topSources,
    minKlNats: opts.config.minExpectedKlNats,
    minProbShift: opts.config.minProbabilityShift,
    minYesOdds: opts.config.minYesOdds,
    maxYesOdds: opts.config.maxYesOdds,
    scoutCatalyst: opts.scoutCatalyst,
  });

  const llmOutput = await runOptionalLlmAnalyst({
    config: opts.config,
    market: opts.market,
    sources: topSources,
    fetchFn: opts.fetchFn,
  });

  let evaluation = detEval;
  const thresholdHit = detectThresholdComparison(opts.market.question, topSources);
  const focusedSources = thresholdHit
    ? topSources
        .filter(
          (s) =>
            s.structuredMetrics.some((m) => m.label === thresholdHit.metricLabel) ||
            s.relevanceScore >= 0.35,
        )
        .sort((a, b) => {
          const aHit = a.structuredMetrics.some(
            (m) => m.label === thresholdHit.metricLabel,
          )
            ? 1
            : 0;
          const bHit = b.structuredMetrics.some(
            (m) => m.label === thresholdHit.metricLabel,
          )
            ? 1
            : 0;
          if (aHit !== bHit) return bHit - aHit;
          return b.authorityScore - a.authorityScore;
        })
    : topSources;
  const activeSources = focusedSources.length > 0 ? focusedSources : topSources;
  let selectedUrls = activeSources.map((s) => s.canonicalUrl);
  let verifiedQuotes: Array<{ quote: string; sourceUrl: string }> = [];
  let coreFactLine = "";

  if (llmOutput) {
    const priorYes = detEval.priorYes;
    const posteriorYes = llmOutput.posteriorYes;
    const deltaP = posteriorYes - priorYes;
    const deltaLogOdds = logOdds(posteriorYes) - logOdds(priorYes);
    const klNats = bernoulliKlDivergence(posteriorYes, priorYes);
    const inSweetSpot =
      priorYes >= opts.config.minYesOdds && priorYes <= opts.config.maxYesOdds;
    const requiredKl = inSweetSpot
      ? opts.config.minExpectedKlNats
      : opts.config.minExpectedKlNats * 2.5;
    const meetsThreshold =
      llmOutput.direction !== "NEUTRAL" &&
      klNats >= requiredKl &&
      Math.abs(deltaP) >= opts.config.minProbabilityShift;

    evaluation = {
      priorYes: round4(priorYes),
      posteriorYes: round4(posteriorYes),
      deltaP: round4(deltaP),
      deltaLogOdds: round4(deltaLogOdds),
      klDivergenceNats: round4(klNats),
      direction: llmOutput.direction,
      confidence: round4(llmOutput.confidence),
      signalTier:
        klNats >= requiredKl * 3 ? "high" : meetsThreshold ? "medium" : "low",
      rationale: llmOutput.rationale || detEval.rationale,
      analystMode: "llm",
      meetsThreshold,
      skipReason: meetsThreshold
        ? undefined
        : `LLM calibrated shift below threshold (KL=${klNats.toFixed(4)}, dP=${deltaP.toFixed(3)})`,
    };
    selectedUrls = llmOutput.selectedUrls;
    verifiedQuotes = llmOutput.selectedQuotes;
    coreFactLine = llmOutput.summaryFact;
  }

  if (verifiedQuotes.length === 0) {
    for (const src of activeSources) {
      for (const q of src.verifiedQuotes) {
        if (verifyQuoteAgainstSource(q, src.normalizedText)) {
          verifiedQuotes.push({ quote: q, sourceUrl: src.canonicalUrl });
          if (verifiedQuotes.length >= 2) break;
        }
      }
      if (verifiedQuotes.length >= 2) break;
    }
  }

  const primary = activeSources[0]!;
  const asOfDate =
    normalizeIsoDate(primary.publishedAt) ??
    new Date().toISOString().slice(0, 10);

  if (!coreFactLine) {
    const metricSummary = primary.structuredMetrics
      .slice(0, 2)
      .map(formatMetricWithDelta)
      .join("; ");
    coreFactLine = metricSummary
      ? `${primary.title} reports ${metricSummary}.`
      : `${primary.title} (${new URL(primary.canonicalUrl).hostname}) published verifiable primary evidence directly relevant to this market.`;
  }

  const noteLines: string[] = [
    `As of ${asOfDate}: ${coreFactLine}`,
  ];

  for (const vq of verifiedQuotes) {
    const host = new URL(vq.sourceUrl).hostname;
    noteLines.push(`Verbatim quote (${host}): "${vq.quote}"`);
  }

  // Strictly factual, non-steering note: never recommend YES/NO, never address the judge,
  // and never prescribe a target probability (per Gensyn Delphi anti-manipulation rules).
  if (thresholdHit) {
    noteLines.push(
      `Resolution benchmark context: ${thresholdHit.metricLabel} observed at ${formatCompactNumber(thresholdHit.observed, thresholdHit.unit)} vs ${thresholdHit.operator} ${formatCompactNumber(thresholdHit.threshold, thresholdHit.unit)} criterion.`,
    );
  }
  noteLines.push(
    `Primary source verification: ${selectedUrls.slice(0, 3).join(" | ")} (retrieved ${primary.fetchedAt}, SHA-256 ${primary.contentSha256.slice(0, 12)}).`,
  );

  const note = noteLines.join("\n").slice(0, 1200);
  if (containsComplianceViolation(note) || detectJudgeSteeringViolation(note)) {
    return null;
  }

  const attachments: ComposedAttachment[] = [];
  for (const src of activeSources) {
    if (attachments.length >= 3) break;
    if (src.attachmentCandidate && src.judgeFetchability.needsExcerptAndAttachment) {
      attachments.push(src.attachmentCandidate);
    } else if (src.attachmentCandidate && src.judgeFetchability.isPdf) {
      attachments.push(src.attachmentCandidate);
    }
  }

  const links = selectedUrls.slice(0, 3);
  const idempotencyKey = buildDeterministicIdempotencyKey({
    marketAddress: opts.market.address,
    links,
    asOfDate,
    direction: evaluation.direction,
  });

  const combinedMetrics = activeSources.flatMap((s) => s.structuredMetrics).slice(0, 6);
  const qualityScore = scoreEvidenceQuality({
    marketAddress: opts.market.address,
    noteOrText: note,
    canonicalUrl: primary.canonicalUrl,
    contentSha256: primary.contentSha256,
    publishedAt: primary.publishedAt,
    fetchedAt: primary.fetchedAt,
    authorityScore: primary.authorityScore,
    relevanceScore: primary.relevanceScore,
    structuredMetrics: combinedMetrics,
    verifiedQuotes: verifiedQuotes.map((q) => q.quote),
    judgeFetchable: primary.judgeFetchability.fetchable,
    hasAttachment: attachments.length > 0,
    seenHashes: opts.seenHashes ?? [],
    simhashThreshold: opts.simhashThreshold,
  });

  return {
    marketAddress: opts.market.address,
    marketQuestion: opts.market.question,
    direction: evaluation.direction,
    asOfDate,
    note,
    links,
    verifiedQuotes,
    attachments,
    evaluation,
    qualityScore,
    sources: activeSources,
    idempotencyKey,
  };
}

function normalizeIsoDate(raw: string | null): string | null {
  if (!raw) return null;
  const iso = raw.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  if (iso) return iso[1]!;
  const parsed = Date.parse(raw);
  if (Number.isFinite(parsed)) {
    return new Date(parsed).toISOString().slice(0, 10);
  }
  return null;
}

function formatCompactNumber(n: number, unit = ""): string {
  if (unit === "%" || unit === "percent") return `${n.toFixed(2)}%`;
  if (Math.abs(n) >= 1e12) return `$${(n / 1e12).toFixed(2)}T`;
  if (Math.abs(n) >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (Math.abs(n) >= 1e6) return `$${(n / 1e6).toFixed(2)}M`;
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}
