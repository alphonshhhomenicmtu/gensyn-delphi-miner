import type {
  DedupDecision,
  EvidenceDirection,
  ExistingMarketEvidence,
  ExtractedMetric,
  FactFingerprint,
  SeenEvidenceHashRecord,
} from "../types.js";
import { canonicalizeUrl, extractDateFromText } from "./verifier.js";
import {
  computeCanonicalUrlHash,
  computeFactHash,
  computeSimHash64,
  hammingDistanceHex64,
} from "./quality-scorer.js";

const STOPWORDS = new Set([
  "the", "and", "for", "that", "this", "with", "from", "have", "has", "had",
  "was", "were", "will", "would", "could", "should", "been", "being", "into",
  "about", "after", "before", "over", "under", "between", "through", "during",
  "above", "below", "their", "there", "these", "those", "which", "where",
  "when", "while", "what", "who", "whom", "whose", "because", "since", "until",
  "also", "more", "most", "some", "such", "than", "then", "very", "just",
  "only", "still", "even", "much", "many", "each", "other", "both", "same",
  "report", "reported", "according", "source", "market", "evidence", "data",
  "official", "published", "update", "updated", "statement", "shows", "showed",
]);

export function buildFactFingerprint(
  note: string,
  links: string[],
): FactFingerprint {
  const canonicalUrls: string[] = [];
  for (const link of links) {
    try {
      canonicalUrls.push(canonicalizeUrl(link));
    } catch {
      canonicalUrls.push(link.trim().toLowerCase());
    }
  }

  // Extract capitalized entities and ticker-like tokens (e.g., "Federal Reserve", "BTC", "FOMC", "SEC")
  const entityMatches =
    note.match(
      /\b(?:[A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2}|[A-Z]{2,6}\d?)\b/g,
    ) ?? [];
  const entities = Array.from(
    new Set(
      entityMatches
        .map((e) => e.trim().toLowerCase())
        .filter((e) => e.length >= 2 && !STOPWORDS.has(e) && e !== "as" && e !== "as of"),
    ),
  );

  // Extract quantitative figures (percentages, dollar figures, counts, basis points)
  const numberMatches =
    note.match(
      /(?:\$\s*)?-?\d+(?:,\d{3})*(?:\.\d+)?(?:\s*(?:%|bps|bp|million|billion|trillion|m|bn|k|t|usd|usdc))?/gi,
    ) ?? [];
  const numbers = Array.from(
    new Set(
      numberMatches
        .map((n) => n.replace(/[,\s]+/g, "").toLowerCase())
        // Ignore pure calendar years 2020-2035 inside numbers (captured in dates instead)
        .filter((n) => !/^(?:202\d|203\d)$/.test(n) && n.length >= 1),
    ),
  );

  // Extract ISO or month-year dates
  const datesSet = new Set<string>();
  const singleDate = extractDateFromText(note);
  if (singleDate) datesSet.add(singleDate);
  for (const m of note.matchAll(/\b(202\d|203\d)-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b/g)) {
    datesSet.add(m[0]);
  }
  for (const m of note.matchAll(/\b(Q[1-4]\s*202\d)\b/gi)) {
    datesSet.add(m[1]!.replace(/\s+/g, "").toUpperCase());
  }

  const tokens = tokenizeContent(note);
  const trigrams = buildTrigrams(tokens);

  return {
    canonicalUrls: Array.from(new Set(canonicalUrls)),
    entities,
    numbers,
    dates: Array.from(datesSet),
    tokens: Array.from(new Set(tokens)),
    trigrams: Array.from(new Set(trigrams)),
  };
}

export function tokenizeContent(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[^a-z0-9.%$-]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOPWORDS.has(w));
}

function buildTrigrams(tokens: string[]): string[] {
  if (tokens.length < 3) return tokens;
  const out: string[] = [];
  for (let i = 0; i <= tokens.length - 3; i += 1) {
    out.push(`${tokens[i]} ${tokens[i + 1]} ${tokens[i + 2]}`);
  }
  return out;
}

export function jaccardSimilarity(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const setA = new Set(a);
  const setB = new Set(b);
  let inter = 0;
  for (const x of setA) {
    if (setB.has(x)) inter += 1;
  }
  const union = setA.size + setB.size - inter;
  return union === 0 ? 0 : inter / union;
}

export function cosineTokenSimilarity(aText: string, bText: string): number {
  const aTokens = tokenizeContent(aText);
  const bTokens = tokenizeContent(bText);
  if (aTokens.length === 0 || bTokens.length === 0) return 0;

  const freqA = new Map<string, number>();
  const freqB = new Map<string, number>();
  for (const t of aTokens) freqA.set(t, (freqA.get(t) ?? 0) + 1);
  for (const t of bTokens) freqB.set(t, (freqB.get(t) ?? 0) + 1);

  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (const [t, va] of freqA) {
    normA += va * va;
    const vb = freqB.get(t);
    if (vb) dot += va * vb;
  }
  for (const vb of freqB.values()) {
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

export interface DedupCheckInput {
  candidateNote: string;
  candidateLinks: string[];
  candidateDirection: EvidenceDirection;
  existingEvidence: ExistingMarketEvidence[];
  activeMarketStance: EvidenceDirection | null;
  similarityThreshold: number;
  blockOpposingStance: boolean;
  seenHashes?: SeenEvidenceHashRecord[];
  candidateContentSha256?: string;
  candidateMetrics?: ExtractedMetric[];
  candidatePublishedAt?: string | null;
  simhashThreshold?: number;
  llmEquivalenceJudge?: (
    candidateNote: string,
    existingNote: string,
  ) => Promise<{ sameFact: boolean; explanation: string }>;
}

/**
 * Multi-layer Semantic, Seen-Hash, SimHash & Factual Deduplication + Anti-Self-Cancellation Guard.
 * Enforces two core Delphi competition rules:
 *   1. Opposing evidence on both sides of a market cancels out in the ranking.
 *   2. Restating an already-submitted fact (even via a different URL/quote/language) earns $0.
 */
export async function checkEvidenceDeduplication(
  input: DedupCheckInput,
): Promise<DedupDecision> {
  // Layer 0: Anti-self-cancellation guard
  if (
    input.blockOpposingStance &&
    input.activeMarketStance &&
    input.activeMarketStance !== "NEUTRAL" &&
    input.candidateDirection !== "NEUTRAL" &&
    input.candidateDirection !== input.activeMarketStance
  ) {
    return {
      isDuplicate: false,
      isOpposingStance: true,
      reason: `Blocked opposing-side submission (${input.candidateDirection}) on market where active stance is ${input.activeMarketStance} (prevents Delphi opposing-side score cancellation).`,
      maxSimilarity: 0,
      method: "opposing_stance",
    };
  }

  // Layer 0.5: Persisted SQLite/JSONL seen-hashes ledger (SHA-256, canonical URL hash, fact hash, SimHash64)
  if (input.seenHashes && input.seenHashes.length > 0) {
    const candidateUrlHashes = input.candidateLinks.map((u) => ({
      url: u,
      hash: computeCanonicalUrlHash(u),
    }));
    const candidateFactHash = computeFactHash(
      input.candidateNote,
      input.candidateMetrics ?? [],
      input.candidatePublishedAt ?? null,
    );
    const candidateSimhash = computeSimHash64(input.candidateNote);
    const simhashLimit = input.simhashThreshold ?? 5;

    for (const seen of input.seenHashes) {
      if (
        input.candidateContentSha256 &&
        seen.contentSha256 === input.candidateContentSha256
      ) {
        return {
          isDuplicate: true,
          isOpposingStance: false,
          reason: `Persisted seen-hashes ledger matched exact content SHA-256 (${seen.contentSha256.slice(0, 12)}).`,
          maxSimilarity: 1.0,
          method: "seen_hash",
          matchedSubmissionId: seen.id,
          matchedUrl: seen.canonicalUrl,
        };
      }
      for (const item of candidateUrlHashes) {
        if (seen.canonicalUrlHash === item.hash) {
          return {
            isDuplicate: true,
            isOpposingStance: false,
            reason: `Persisted seen-hashes ledger matched canonical URL (${seen.canonicalUrl}).`,
            maxSimilarity: 1.0,
            method: "canonical_url",
            matchedSubmissionId: seen.id,
            matchedUrl: seen.canonicalUrl,
          };
        }
      }
      if (seen.factHash === candidateFactHash) {
        return {
          isDuplicate: true,
          isOpposingStance: false,
          reason: `Persisted seen-hashes ledger matched identical fact hash (${candidateFactHash.slice(0, 12)}).`,
          maxSimilarity: 0.96,
          method: "seen_hash",
          matchedSubmissionId: seen.id,
        };
      }
      const dist = hammingDistanceHex64(candidateSimhash, seen.simhash64);
      if (dist <= simhashLimit) {
        return {
          isDuplicate: true,
          isOpposingStance: false,
          reason: `Persisted seen-hashes SimHash64 near-duplicate detected (hamming=${dist} <= ${simhashLimit}).`,
          maxSimilarity: Math.round((1 - dist / 64) * 1000) / 1000,
          method: "simhash_near_duplicate",
          matchedSubmissionId: seen.id,
        };
      }
    }
  }

  const candFp = buildFactFingerprint(input.candidateNote, input.candidateLinks);
  let bestSimilarity = 0;
  let bestMatch: ExistingMarketEvidence | undefined;

  for (const existing of input.existingEvidence) {
    // Ignore failed or unmatched remote records that did not consume factual novelty
    if (existing.status === "failed" || existing.status === "unmatched") {
      continue;
    }
    const existFp = buildFactFingerprint(existing.note, existing.links);

    // Layer 1: Canonical URL match
    for (const url of candFp.canonicalUrls) {
      if (existFp.canonicalUrls.includes(url)) {
        return {
          isDuplicate: true,
          isOpposingStance: false,
          reason: `Canonical URL already submitted on this market (${url}).`,
          maxSimilarity: 1.0,
          method: "canonical_url",
          matchedSubmissionId: existing.submissionId,
          matchedUrl: url,
        };
      }
    }

    // Layer 2: Fact Fingerprint Overlap (same entity + same quantitative figure + same date)
    const entityOverlap = jaccardSimilarity(candFp.entities, existFp.entities);
    const numOverlap = jaccardSimilarity(candFp.numbers, existFp.numbers);
    const dateOverlap = jaccardSimilarity(candFp.dates, existFp.dates);

    if (
      candFp.numbers.length > 0 &&
      existFp.numbers.length > 0 &&
      numOverlap >= 0.45 &&
      entityOverlap >= 0.3 &&
      (dateOverlap > 0 || (candFp.dates.length === 0 && existFp.dates.length === 0))
    ) {
      const fpScore = Math.min(
        1,
        0.45 * numOverlap + 0.35 * entityOverlap + 0.2 * Math.max(dateOverlap, 0.5),
      );
      return {
        isDuplicate: true,
        isOpposingStance: false,
        reason: `Fact fingerprint collision (entity=${entityOverlap.toFixed(2)}, metrics=${numOverlap.toFixed(2)}, dates=${dateOverlap.toFixed(2)}) with submission ${existing.submissionId} — different URL/phrasing for the same underlying fact earns $0.`,
        maxSimilarity: fpScore,
        method: "fact_fingerprint",
        matchedSubmissionId: existing.submissionId,
      };
    }

    // Layer 3: Blended semantic/lexical similarity (token cosine + trigram Jaccard)
    const cosine = cosineTokenSimilarity(input.candidateNote, existing.note);
    const trigram = jaccardSimilarity(candFp.trigrams, existFp.trigrams);
    const blended = 0.72 * cosine + 0.28 * trigram;

    if (blended > bestSimilarity) {
      bestSimilarity = blended;
      bestMatch = existing;
    }

    if (blended >= input.similarityThreshold) {
      return {
        isDuplicate: true,
        isOpposingStance: false,
        reason: `High semantic similarity (${blended.toFixed(2)} >= ${input.similarityThreshold}) with prior submission ${existing.submissionId}.`,
        maxSimilarity: blended,
        method: "semantic_similarity",
        matchedSubmissionId: existing.submissionId,
      };
    }
  }

  // Layer 4: Optional LLM equivalence check in the ambiguous similarity band
  if (
    input.llmEquivalenceJudge &&
    bestMatch &&
    bestSimilarity >= 0.32 &&
    bestSimilarity < input.similarityThreshold
  ) {
    try {
      const verdict = await input.llmEquivalenceJudge(
        input.candidateNote,
        bestMatch.note,
      );
      if (verdict.sameFact) {
        return {
          isDuplicate: true,
          isOpposingStance: false,
          reason: `LLM equivalence check flagged duplicate fact against ${bestMatch.submissionId}: ${verdict.explanation}`,
          maxSimilarity: bestSimilarity,
          method: "llm_equivalence",
          matchedSubmissionId: bestMatch.submissionId,
        };
      }
    } catch {
      // Fail open on optional LLM check; deterministic guards already executed.
    }
  }

  return {
    isDuplicate: false,
    isOpposingStance: false,
    reason: "Distinct verified fact; clear to evaluate and submit.",
    maxSimilarity: Math.round(bestSimilarity * 1000) / 1000,
    method: "none",
  };
}
