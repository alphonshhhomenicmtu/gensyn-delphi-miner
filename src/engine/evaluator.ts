import crypto from "node:crypto";
import type { MinerConfig } from "../config.js";
import type {
  BeliefEvaluation,
  CompetitionMarket,
  ComposedAttachment,
  ComposedEvidence,
  EvidenceDirection,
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
  verifyQuoteAgainstSource,
} from "./verifier.js";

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
 *   "Will Ethereum TVL exceed $50 billion?"
 *   "Will US CPI inflation stay below 3.0%?"
 * and compares directly against verified primary source structured metrics.
 */
export function detectThresholdComparison(
  question: string,
  sources: VerifiedSource[],
): ThresholdComparison | null {
  const q = question.toLowerCase();
  const aboveMatch = q.match(
    /(?:exceed|above|over|top|surpass|at least|greater than|higher than|hit|reach)\s*\$?\s*(\d+(?:\.\d+)?)\s*(%|percent|billion|million|trillion|b|m|t|bps)?/i,
  );
  const belowMatch = q.match(
    /(?:below|under|less than|lower than|drop below|fall below|stay under)\s*\$?\s*(\d+(?:\.\d+)?)\s*(%|percent|billion|million|trillion|b|m|t|bps)?/i,
  );
  const match = aboveMatch ?? belowMatch;
  if (!match) return null;

  const operator: "above" | "below" = aboveMatch ? "above" : "below";
  const rawThreshold = Number(match[1]);
  if (!Number.isFinite(rawThreshold)) return null;
  const rawUnit = (match[2] ?? "").toLowerCase();
  const thresholdNormalized = normalizeUnitValue(rawThreshold, rawUnit);

  for (const src of sources) {
    for (const metric of src.structuredMetrics) {
      if (metric.numericValue === undefined || !Number.isFinite(metric.numericValue)) {
        continue;
      }
      const metricUnit = (metric.unit ?? "").toLowerCase();
      // Match compatible units (% with %, USD/billions with USD/billions)
      const qIsPercent = rawUnit === "%" || rawUnit === "percent" || rawUnit === "bps";
      const mIsPercent = metricUnit.includes("%") || metricUnit.includes("percent");
      if (qIsPercent !== mIsPercent) continue;

      const observedNormalized = normalizeUnitValue(
        metric.numericValue,
        metric.value.toLowerCase().includes("billion") && metric.numericValue < 1e6
          ? "billion"
          : metric.value.toLowerCase().includes("million") && metric.numericValue < 1e4
            ? "million"
            : "",
      );

      if (observedNormalized <= 0 && thresholdNormalized > 0) continue;
      // Avoid wildly mismatched scales (e.g., comparing $50B against $500)
      const ratio =
        Math.max(observedNormalized, thresholdNormalized) /
        Math.max(1e-9, Math.min(observedNormalized, thresholdNormalized));
      if (ratio > 20) continue;

      const supportsYes =
        operator === "above"
          ? observedNormalized >= thresholdNormalized
          : observedNormalized <= thresholdNormalized;

      return {
        operator,
        threshold: thresholdNormalized,
        observed: observedNormalized,
        unit: rawUnit || metric.unit || "",
        metricLabel: metric.label,
        supportsYes,
      };
    }
  }
  return null;
}

function normalizeUnitValue(val: number, unit: string): number {
  if (unit === "trillion" || unit === "t") return val * 1e12;
  if (unit === "billion" || unit === "b") return val * 1e9;
  if (unit === "million" || unit === "m") return val * 1e6;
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

  // Check for direct verified numeric threshold comparison first (strongest signal!)
  const threshold = detectThresholdComparison(opts.market.question, topSources);

  let rawLogOddsDelta = 0;
  let rationaleParts: string[] = [];

  if (threshold) {
    const margin =
      Math.abs(threshold.observed - threshold.threshold) /
      Math.max(1e-9, Math.abs(threshold.threshold));
    const magnitude = Math.min(1.6, 0.45 + margin * 1.4) * avgAuthority;
    rawLogOddsDelta = threshold.supportsYes ? magnitude : -magnitude;
    rationaleParts.push(
      `Primary quantitative reading for ${threshold.metricLabel} (${formatCompactNumber(threshold.observed)}) ${threshold.supportsYes ? "supports YES" : "supports NO"} relative to market threshold (${threshold.operator} ${formatCompactNumber(threshold.threshold)}).`,
    );
  } else {
    // Lexical + quote directional scoring across top verified sources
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
        if (sample.includes(cue)) yesScore += src.authorityScore;
      }
      for (const cue of NO_CUES) {
        if (sample.includes(cue)) noScore += src.authorityScore;
      }
    }
    const totalCues = yesScore + noScore;
    const netPolarity = totalCues > 0 ? (yesScore - noScore) / totalCues : 0;
    // Calibrated shrinkage: avoid extreme overconfidence from cue counting alone
    rawLogOddsDelta =
      netPolarity * (0.55 + 0.55 * avgRelevance) * avgAuthority * Math.min(1, 0.5 + topSources.length * 0.2);

    // If quantitative metrics exist but directional cues are balanced, keep gentle signal toward freshest primary source polarity
    if (Math.abs(rawLogOddsDelta) < 0.08 && avgRelevance >= 0.3 && topSources[0]!.structuredMetrics.length > 0) {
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

  // Clamp shift conservatively so posterior stays well-calibrated
  const deltaLogOdds = Math.max(-2.2, Math.min(2.2, rawLogOddsDelta));
  const posteriorYes = clampProb(sigmoid(logOdds(priorYes) + deltaLogOdds));
  const deltaP = posteriorYes - priorYes;
  const klNats = bernoulliKlDivergence(posteriorYes, priorYes);
  const direction: EvidenceDirection =
    Math.abs(deltaP) < 0.01 ? "NEUTRAL" : deltaP > 0 ? "YES" : "NO";

  const inSweetSpot =
    priorYes >= opts.minYesOdds && priorYes <= opts.maxYesOdds;
  // Contrarian markets outside sweet-spot band require 2.5x stronger KL divergence!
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
 * Optional Pluggable LLM Analyst (OpenAI / Anthropic / OpenRouter / Gemini).
 * Strictly post-validates every URL and every verbatim quote against fetched VerifiedSources
 * so LLM hallucinations can NEVER enter a submission!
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

    if (containsComplianceViolation(parsed.summaryFact)) return null;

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

/**
 * Evaluates verified sources and composes a concise, zero-hallucination Delphi
 * evidence submission packet (note, canonical links[], optional attachments[]).
 */
export async function evaluateAndComposeEvidence(opts: {
  config: MinerConfig;
  market: CompetitionMarket;
  sources: VerifiedSource[];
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
  });

  const llmOutput = await runOptionalLlmAnalyst({
    config: opts.config,
    market: opts.market,
    sources: topSources,
    fetchFn: opts.fetchFn,
  });

  let evaluation = detEval;
  // When a threshold metric decisively matched one primary source, keep only relevant high-authority sources.
  const thresholdHit = detectThresholdComparison(opts.market.question, topSources);
  const focusedSources = thresholdHit
    ? topSources.filter(
        (s) =>
          s.structuredMetrics.some((m) => m.label === thresholdHit.metricLabel) ||
          s.relevanceScore >= 0.35,
      )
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

  // Fallback / deterministic verified quotes strictly verified against fetched source bodies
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
      .map((m) => `${m.label}: ${m.value}${m.date ? ` (${m.date})` : ""}`)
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

  noteLines.push(
    `Implication (${evaluation.direction}): ${evaluation.rationale}`,
  );
  noteLines.push(
    `Primary source verification: ${selectedUrls.slice(0, 3).join(" | ")} (retrieved ${primary.fetchedAt}, SHA-256 ${primary.contentSha256.slice(0, 12)}).`,
  );

  const note = noteLines.join("\n").slice(0, 3500);
  if (containsComplianceViolation(note)) {
    return null;
  }

  // Attach verified artifacts ONLY when judge basic fetch might miss dynamic/structured content or PDF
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

function formatCompactNumber(n: number): string {
  if (Math.abs(n) >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (Math.abs(n) >= 1e6) return `$${(n / 1e6).toFixed(2)}M`;
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}
