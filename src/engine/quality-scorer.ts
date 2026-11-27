import crypto from "node:crypto";
import type {
  EvidenceQualityScore,
  ExtractedMetric,
  SeenEvidenceHashRecord,
  VerifiedSource,
} from "../types.js";
import { canonicalizeUrl, extractDateFromText } from "./verifier.js";

const FNV_OFFSET_64 = 0xcbf29ce484222325n;
const FNV_PRIME_64 = 0x100000001b3n;
const MASK_64 = 0xffffffffffffffffn;

const SIMHASH_STOPWORDS = new Set([
  "the", "and", "for", "that", "this", "with", "from", "have", "has", "had",
  "was", "were", "will", "would", "could", "should", "been", "being", "into",
  "about", "after", "before", "over", "under", "between", "through", "during",
  "their", "there", "these", "those", "which", "where", "when", "while", "what",
  "official", "source", "market", "evidence", "primary", "verification", "retrieved",
]);

function fnv1a64(token: string): bigint {
  let hash = FNV_OFFSET_64;
  for (let i = 0; i < token.length; i += 1) {
    hash ^= BigInt(token.charCodeAt(i));
    hash = (hash * FNV_PRIME_64) & MASK_64;
  }
  return hash;
}

/**
 * Deterministic 64-bit SimHash (16-character lowercase hex) for fast near-duplicate
 * detection across rephrased evidence notes and sources.
 */
export function computeSimHash64(text: string): string {
  const tokens = text
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/\(retrieved\s+[^)]+\)/g, " ")
    .replace(/[^a-z0-9.%$-]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !SIMHASH_STOPWORDS.has(w));

  if (tokens.length === 0) return "0".repeat(16);

  const weights = new Int32Array(64);
  const tf = new Map<string, number>();
  for (const t of tokens) {
    tf.set(t, (tf.get(t) ?? 0) + 1);
  }

  for (const [token, count] of tf) {
    // Upweight numbers and tickers so quantitative changes shift SimHash reliably.
    const isNumeric = /\d/.test(token);
    const weight = count * (isNumeric ? 3 : 1);
    const h = fnv1a64(token);
    for (let bit = 0; bit < 64; bit += 1) {
      if (((h >> BigInt(bit)) & 1n) === 1n) {
        weights[bit] = (weights[bit] ?? 0) + weight;
      } else {
        weights[bit] = (weights[bit] ?? 0) - weight;
      }
    }
  }

  let fp = 0n;
  for (let bit = 0; bit < 64; bit += 1) {
    if ((weights[bit] ?? 0) > 0) {
      fp |= 1n << BigInt(bit);
    }
  }
  return fp.toString(16).padStart(16, "0");
}

export function hammingDistanceHex64(aHex: string, bHex: string): number {
  try {
    let xor = (BigInt(`0x${aHex}`) ^ BigInt(`0x${bHex}`)) & MASK_64;
    let dist = 0;
    while (xor !== 0n) {
      xor &= xor - 1n;
      dist += 1;
    }
    return dist;
  } catch {
    return 64;
  }
}

export function computeCanonicalUrlHash(url: string): string {
  let canon = url.trim().toLowerCase();
  try {
    canon = canonicalizeUrl(url);
  } catch {
    // fallback to trimmed lowercase
  }
  return crypto.createHash("sha256").update(canon).digest("hex");
}

/**
 * Computes a deterministic factual fingerprint hash combining normalized metric
 * labels/values, dates, and salient entity tokens so identical facts cited via
 * different mirror URLs collide deterministically.
 */
export function computeFactHash(
  text: string,
  metrics: ExtractedMetric[],
  publishedAt: string | null,
): string {
  const dateKey =
    extractDateFromText(publishedAt ?? "") ??
    extractDateFromText(text) ??
    "undated";

  const metricKeys = metrics
    .slice(0, 4)
    .map((m) => {
      const label = m.label.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
      const numPart =
        m.numericValue !== undefined && Number.isFinite(m.numericValue)
          ? Number(m.numericValue.toPrecision(4)).toString()
          : m.value.toLowerCase().replace(/\s+/g, "");
      return `${label}=${numPart}`;
    })
    .sort();

  const textNumbers = Array.from(
    new Set(
      (text.match(/(?:\$\s*)?-?\d+(?:,\d{3})*(?:\.\d+)?%?/g) ?? [])
        .map((n) => n.replace(/[,\s]+/g, ""))
        .filter((n) => !/^(?:202\d|203\d)$/.test(n)),
    ),
  )
    .sort()
    .slice(0, 6);

  const entities = Array.from(
    new Set(
      (text.match(/\b(?:[A-Z][a-z]+(?:\s+[A-Z][a-z]+)?|[A-Z]{2,6})\b/g) ?? [])
        .map((e) => e.toLowerCase())
        .filter((e) => e.length >= 2 && !SIMHASH_STOPWORDS.has(e) && e !== "as"),
    ),
  )
    .sort()
    .slice(0, 6);

  const canonicalPayload = [
    `d:${dateKey}`,
    `m:${metricKeys.join(",")}`,
    `n:${textNumbers.join(",")}`,
    `e:${entities.join(",")}`,
  ].join("|");

  return crypto.createHash("sha256").update(canonicalPayload).digest("hex");
}

export function computeFreshnessScore(
  publishedAt: string | null,
  fetchedAt: string,
  nowMs = Date.now(),
): number {
  const refStr = publishedAt ?? fetchedAt;
  const parsed = Date.parse(refStr);
  if (!Number.isFinite(parsed)) {
    return publishedAt ? 0.55 : 0.45;
  }
  const ageHours = Math.max(0, (nowMs - parsed) / 3_600_000);
  if (ageHours <= 24) return 1.0;
  if (ageHours <= 72) return 0.94;
  if (ageHours <= 168) return 0.88; // <= 7 days
  if (ageHours <= 720) return 0.76; // <= 30 days
  if (ageHours <= 1440) return 0.62; // <= 60 days
  if (ageHours <= 2160) return 0.48; // <= 90 days
  return Math.max(0.2, 0.48 * Math.exp(-(ageHours - 2160) / 4320));
}

export function computeNumericSpecificityScore(
  text: string,
  metrics: ExtractedMetric[],
): number {
  let score = 0;

  if (metrics.length > 0) {
    score += 0.35;
    const withNumeric = metrics.filter(
      (m) => m.numericValue !== undefined && Number.isFinite(m.numericValue),
    );
    if (withNumeric.length > 0) score += 0.2;
    const withDelta = metrics.filter(
      (m) =>
        (m.delta !== undefined && Number.isFinite(m.delta)) ||
        (m.deltaPercent !== undefined && Number.isFinite(m.deltaPercent)),
    );
    if (withDelta.length > 0) score += 0.2;
    const withTimestamp = metrics.filter((m) => Boolean(m.observedAtUtc || m.date));
    if (withTimestamp.length > 0) score += 0.15;
    const withUnit = metrics.filter((m) => Boolean(m.unit));
    if (withUnit.length > 0) score += 0.1;
    return Math.min(1, round4(score));
  }

  // Fallback for prose-only verified sources: inspect explicit numeric figures, units, and ISO dates.
  const figures =
    text.match(/(?:\$\s*)?-?\d+(?:,\d{3})*(?:\.\d+)?(?:\s*(?:%|percent|bps|million|billion|trillion|usd|usdc))?/gi) ??
    [];
  const nonYearFigures = figures.filter((f) => !/^(?:19|20)\d{2}$/.test(f.trim()));
  if (nonYearFigures.length >= 3) score += 0.45;
  else if (nonYearFigures.length >= 1) score += 0.25;

  if (/%|percent|bps|\$|billion|million|trillion|usd/i.test(text)) score += 0.2;
  if (extractDateFromText(text) !== null) score += 0.15;
  if (/[+-]\d+(?:\.\d+)?%|\b(rose|fell|increased|decreased|up|down|change|delta)\b/i.test(text)) {
    score += 0.1;
  }
  return Math.min(1, round4(score));
}

export function scoreEvidenceQuality(opts: {
  marketAddress: string;
  noteOrText: string;
  canonicalUrl: string;
  contentSha256: string;
  publishedAt: string | null;
  fetchedAt: string;
  authorityScore: number;
  relevanceScore: number;
  structuredMetrics: ExtractedMetric[];
  verifiedQuotes: string[];
  judgeFetchable: boolean;
  hasAttachment: boolean;
  seenHashes: SeenEvidenceHashRecord[];
  simhashThreshold?: number;
  nowMs?: number;
}): EvidenceQualityScore {
  const nowMs = opts.nowMs ?? Date.now();
  const simhashThreshold = opts.simhashThreshold ?? 6;
  const reasons: string[] = [];

  const freshnessScore = round4(
    computeFreshnessScore(opts.publishedAt, opts.fetchedAt, nowMs),
  );
  const authorityScore = round4(Math.min(1, Math.max(0, opts.authorityScore)));
  const numericSpecificityScore = round4(
    computeNumericSpecificityScore(opts.noteOrText, opts.structuredMetrics),
  );

  let verifiability = 0.25; // baseline for live 2xx + SHA-256 verification
  if (opts.verifiedQuotes.length >= 1) verifiability += 0.3;
  if (opts.verifiedQuotes.length >= 2) verifiability += 0.1;
  if (opts.judgeFetchable) verifiability += 0.25;
  else if (opts.hasAttachment) verifiability += 0.22;
  if (opts.hasAttachment && opts.judgeFetchable) verifiability += 0.1;
  const verifiabilityScore = round4(Math.min(1, verifiability));

  const canonicalUrlHash = computeCanonicalUrlHash(opts.canonicalUrl);
  const factHash = computeFactHash(
    opts.noteOrText,
    opts.structuredMetrics,
    opts.publishedAt,
  );
  const simhash64 = computeSimHash64(opts.noteOrText);

  const marketAddr = opts.marketAddress.toLowerCase();
  const relevantSeen = opts.seenHashes.filter(
    (s) => s.marketAddress.toLowerCase() === marketAddr,
  );

  let isDuplicateHash = false;
  let duplicateReason: string | null = null;
  let noveltyScore = 1.0;

  for (const prev of relevantSeen) {
    if (prev.contentSha256 === opts.contentSha256) {
      isDuplicateHash = true;
      duplicateReason = `Exact content SHA-256 already submitted on market (${opts.contentSha256.slice(0, 12)})`;
      noveltyScore = 0;
      break;
    }
    if (prev.canonicalUrlHash === canonicalUrlHash) {
      isDuplicateHash = true;
      duplicateReason = `Canonical URL already recorded in seen-hashes ledger (${opts.canonicalUrl})`;
      noveltyScore = 0;
      break;
    }
    if (prev.factHash === factHash) {
      isDuplicateHash = true;
      duplicateReason = `Fact hash collision (${factHash.slice(0, 12)}) with prior evidence on market`;
      noveltyScore = 0;
      break;
    }
    const dist = hammingDistanceHex64(simhash64, prev.simhash64);
    if (dist <= simhashThreshold) {
      isDuplicateHash = true;
      duplicateReason = `Near-duplicate SimHash64 collision (hamming=${dist} <= ${simhashThreshold}) with prior evidence`;
      noveltyScore = 0;
      break;
    }
    if (dist <= 12) {
      noveltyScore = Math.min(noveltyScore, round4(dist / 16));
    }
  }

  // Penalize bare root homepages (e.g. https://example.com/) which are frequently already
  // claimed by earlier submissions, favoring dated deep links and live API endpoints.
  let isBareHomepage = false;
  try {
    const parsedUrl = new URL(opts.canonicalUrl);
    isBareHomepage =
      (parsedUrl.pathname === "/" || parsedUrl.pathname === "") &&
      parsedUrl.search === "";
  } catch {
    isBareHomepage = false;
  }

  const baseWeighted =
    0.20 * freshnessScore +
    0.32 * authorityScore +
    0.23 * numericSpecificityScore +
    0.15 * verifiabilityScore +
    0.10 * noveltyScore;

  // Apply relevance modulation softly so off-topic noise scores low without penalizing terse primary feeds.
  const relevanceMultiplier = 0.85 + 0.15 * Math.min(1, Math.max(0, opts.relevanceScore));
  const homepagePenalty = isBareHomepage ? 0.82 : 1.0;
  const totalScore = round4(
    isDuplicateHash
      ? baseWeighted * 0.1
      : Math.min(1, baseWeighted * relevanceMultiplier * homepagePenalty),
  );
  if (isBareHomepage) {
    reasons.push("bare root homepage URL discounted in favor of dated deep links");
  }

  if (freshnessScore >= 0.85) reasons.push("fresh primary observation");
  else if (freshnessScore < 0.5) reasons.push("aging publication timestamp");

  if (authorityScore >= 0.92) reasons.push("tier-1 authoritative source");
  if (numericSpecificityScore >= 0.7) reasons.push("high numeric specificity with deltas");
  else if (numericSpecificityScore < 0.35) reasons.push("weak numeric specificity");

  if (isDuplicateHash && duplicateReason) {
    reasons.push(duplicateReason);
  }

  return {
    freshnessScore,
    authorityScore,
    numericSpecificityScore,
    verifiabilityScore,
    noveltyScore: round4(noveltyScore),
    totalScore,
    isDuplicateHash,
    duplicateReason,
    simhash64,
    factHash,
    canonicalUrlHash,
    reasons,
  };
}

export function rankVerifiedSourcesByQuality(
  sources: VerifiedSource[],
  marketAddress: string,
  seenHashes: SeenEvidenceHashRecord[],
  nowMs = Date.now(),
): VerifiedSource[] {
  const scored = sources.map((src) => {
    const qualityScore = scoreEvidenceQuality({
      marketAddress,
      noteOrText: [
        src.title,
        ...src.verifiedQuotes,
        ...src.structuredMetrics.map((m) => `${m.label}: ${m.value}`),
        src.normalizedText.slice(0, 1200),
      ].join(" "),
      canonicalUrl: src.canonicalUrl,
      contentSha256: src.contentSha256,
      publishedAt: src.publishedAt,
      fetchedAt: src.fetchedAt,
      authorityScore: src.authorityScore,
      relevanceScore: src.relevanceScore,
      structuredMetrics: src.structuredMetrics,
      verifiedQuotes: src.verifiedQuotes,
      judgeFetchable: src.judgeFetchability.fetchable,
      hasAttachment: src.attachmentCandidate !== null,
      seenHashes,
      nowMs,
    });
    return { ...src, qualityScore };
  });

  scored.sort((a, b) => {
    const qa = a.qualityScore?.totalScore ?? 0;
    const qb = b.qualityScore?.totalScore ?? 0;
    return qb - qa;
  });

  return scored;
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}
