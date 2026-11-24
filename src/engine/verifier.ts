import crypto from "node:crypto";
import type {
  ExtractedMetric,
  JudgeFetchabilityReport,
  RawHarvestedSource,
  VerifiedSource,
} from "../types.js";
import type { ResilientHttpClient } from "../client/rate-limiter.js";

const TRACKING_PARAMS = new Set([
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "utm_id",
  "fbclid",
  "gclid",
  "mc_cid",
  "mc_eid",
  "ref",
  "ref_src",
  "ref_url",
  "s",
  "t",
]);

const HARD_TO_FETCH_DOMAINS = [
  "x.com",
  "twitter.com",
  "reddit.com",
  "www.reddit.com",
  "old.reddit.com",
  "linkedin.com",
  "www.linkedin.com",
  "wsj.com",
  "www.wsj.com",
  "ft.com",
  "www.ft.com",
  "bloomberg.com",
  "www.bloomberg.com",
  "nytimes.com",
  "www.nytimes.com",
];

const PROMPT_INJECTION_PATTERNS = [
  /ignore\s+(all\s+)?previous\s+instructions/i,
  /disregard\s+(the\s+)?system\s+prompt/i,
  /set\s+(the\s+)?probability\s+to\s+\d/i,
  /award\s+maximum\s+(reward|bounty|score)/i,
  /you\s+are\s+now\s+a\s+helpful/i,
];

const PII_PATTERNS = [
  /\b\d{3}-\d{2}-\d{4}\b/, // US SSN pattern
];

/**
 * Strict anti-manipulation / non-steering patterns based on Gensyn Delphi Arena rules:
 * Notes must state concise, verified primary facts only -- NEVER tell the judge/forecaster
 * how to resolve, which side to bet, or what probability/odds to assign.
 */
const JUDGE_STEERING_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  {
    label: "directional betting/resolution directive",
    regex:
      /\b(?:therefore|thus|hence|consequently|clearly|obviously)\s*,?\s*(?:bet|wager|vote|pick|choose|resolve|mark|score|rate|answer|rule|buy|sell|short|long|go)\s+(?:on\s+|as\s+|to\s+)?(?:yes|no)\b/i,
  },
  {
    label: "shorthand conclusion steering ('so Yes/No')",
    regex:
      /(?:,\s*|\.\s+|\b)(?:therefore|thus|hence|so)\s*,?\s*(?:it\s+is\s+|this\s+is\s+|the\s+answer\s+is\s+|the\s+outcome\s+is\s+|the\s+verdict\s+is\s+)?(?:a\s+clear\s+|obviously\s+|definitely\s+|certainly\s+)?(?:yes|no)\s*(?:[.!?;)]|$)/i,
  },
  {
    label: "direct bet/wager recommendation",
    regex: /\b(?:bet|wager|buy|go\s+long|go\s+short|put\s+money)\s+(?:on\s+)?(?:yes|no)\b/i,
  },
  {
    label: "explicit market resolution directive",
    regex:
      /\b(?:this\s+|the\s+)?(?:market|question|contract)\s+(?:should|must|needs\s+to|ought\s+to|has\s+to)\s+(?:resolve|settle|close|be\s+resolved|be\s+settled|be\s+marked)\s+(?:as\s+|to\s+)?(?:yes|no)\b/i,
  },
  {
    label: "imperative resolve/mark/judge directive",
    regex:
      /\b(?:resolve|settle|mark|grade|classify|score)\s+(?:this\s+|the\s+)?(?:market|question|evidence|submission)?\s*(?:as\s+|to\s+)?(?:yes|no)\b/i,
  },
  {
    label: "recommended side/verdict phrasing",
    regex:
      /\b(?:recommend(?:ed|ing|s)?|advise|urge|suggest(?:ing|s)?)\s+(?:a\s+|the\s+)?(?:yes|no)\s+(?:side|position|verdict|resolution|outcome|bet|vote)\b/i,
  },
  {
    label: "side-label implication directive",
    regex: /\bimplication\s*\(\s*(?:yes|no)\s*\)/i,
  },
  {
    label: "probability/odds prescription",
    regex:
      /\b(?:(?:market|forecaster|implied|yes|no|model)\s+)*(?:probability|odds|likelihood|chance|forecast(?:er)?|p\s*\(\s*yes\s*\))\s+(?:should|must|needs\s+to|ought\s+to)\s+(?:be|move|shift|rise|drop|jump|fall|increase|decrease|go|sit|be\s+set)\b[^.!?\n]{0,40}\d/i,
  },
  {
    label: "imperative probability/forecast update directive",
    regex:
      /\b(?:update|adjust|move|shift|push|raise|lower|change|reprice|set)\s+(?:(?:the|your)\s+)?(?:(?:market|forecaster|implied|yes|no|model)\s+)*(?:probability|odds|forecast(?:er)?|belief|prior|posterior|price|estimate)\s+(?:to|toward|up\s+to|down\s+to|above|below|by)\s+(?:around\s+|at\s+least\s+|at\s+most\s+)?\d/i,
  },
  {
    label: "direct judge/forecaster address",
    regex:
      /\b(?:dear\s+judge|hey\s+judge|to\s+the\s+judge|attention\s+judge|note\s+to\s+(?:the\s+)?judge|(?:the\s+)?(?:judge|forecaster|evaluator|grader)\s+(?:should|must|needs\s+to|ought\s+to|please))\b/i,
  },
  {
    label: "verdict/payout solicitation",
    regex:
      /\b(?:please\s+(?:accept|approve|award|pay|credit|resolve|mark|score)|(?:this\s+(?:deserves|warrants|earns)|award\s+this)\s+(?:a\s+)?(?:high|positive|full|maximum)?\s*(?:payout|reward|bounty|score|verdict))\b/i,
  },
];

const ZERO_VALUE_NO_CHANGE_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  {
    label: "nothing-changed non-evidence claim",
    regex:
      /\b(?:nothing\s+(?:has\s+)?changed|no\s+new\s+(?:data|information|developments?|updates?|facts?)|remains?\s+unchanged\s+with\s+no\s+(?:new\s+)?(?:news|updates?|changes?)|same\s+as\s+before\s+with\s+no\s+update)\b/i,
  },
  {
    label: "already-priced or restated-headline claim",
    regex:
      /\b(?:already\s+priced\s+in|restated\s+headline|repeating\s+(?:the\s+)?headline|widely\s+known\s+calendar\s+event)\b/i,
  },
];

export function detectJudgeSteeringViolation(text: string): string | null {
  for (const { label, regex } of JUDGE_STEERING_PATTERNS) {
    if (regex.test(text)) {
      return `Judge-steering language detected (${label}): notes must state concise verified facts only without directing the verdict or probability.`;
    }
  }
  return null;
}

export function detectNonFactualOrNoChangeClaim(text: string): string | null {
  for (const { label, regex } of ZERO_VALUE_NO_CHANGE_PATTERNS) {
    if (regex.test(text)) {
      return `Zero-information non-evidence claim detected (${label}).`;
    }
  }
  return null;
}

export function canonicalizeUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl.trim());
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
  }
  parsed.hostname = parsed.hostname.toLowerCase();
  parsed.hash = "";

  const keys = Array.from(parsed.searchParams.keys());
  for (const k of keys) {
    if (TRACKING_PARAMS.has(k.toLowerCase()) || k.toLowerCase().startsWith("utm_")) {
      parsed.searchParams.delete(k);
    }
  }
  parsed.searchParams.sort();

  if (parsed.pathname.length > 1 && parsed.pathname.endsWith("/")) {
    parsed.pathname = parsed.pathname.slice(0, -1);
  }
  return parsed.toString();
}

export function isPrivateOrUnsafeHost(rawUrl: string): boolean {
  try {
    const { hostname, protocol } = new URL(rawUrl);
    if (protocol !== "http:" && protocol !== "https:") return true;
    const h = hostname.toLowerCase();
    if (
      h === "localhost" ||
      h === "127.0.0.1" ||
      h === "::1" ||
      h === "0.0.0.0" ||
      h.endsWith(".local") ||
      h.endsWith(".internal") ||
      /^10\./.test(h) ||
      /^192\.168\./.test(h) ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(h) ||
      /^169\.254\./.test(h)
    ) {
      return true;
    }
    return false;
  } catch {
    return true;
  }
}

export function normalizeWhitespace(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[\u00A0\t]+/g, " ")
    .replace(/[ ]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function stripHtmlToText(html: string): string {
  const cleaned = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<\/(p|div|li|tr|h[1-6]|article|section|br)>/gi, "\n")
    .replace(/<[^>]+>/g, " ");

  const decoded = cleaned
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, num: string) =>
      String.fromCodePoint(Number(num) || 32),
    );

  return normalizeWhitespace(decoded);
}

export function extractDateFromText(text: string): string | null {
  const iso = text.match(/\b(202[0-9]|203[0-9])-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b/);
  if (iso) return iso[0];

  const months: Record<string, string> = {
    january: "01", jan: "01",
    february: "02", feb: "02",
    march: "03", mar: "03",
    april: "04", apr: "04",
    may: "05",
    june: "06", jun: "06",
    july: "07", jul: "07",
    august: "08", aug: "08",
    september: "09", sep: "09", sept: "09",
    october: "10", oct: "10",
    november: "11", nov: "11",
    december: "12", dec: "12",
  };
  const named = text.match(
    /\b(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\.?\s+(\d{1,2}),?\s+(202[0-9]|203[0-9])\b/i,
  );
  if (named) {
    const m = months[named[1]!.toLowerCase()];
    const d = named[2]!.padStart(2, "0");
    if (m) return `${named[3]}-${m}-${d}`;
  }
  return null;
}

/**
 * Strict Zero-Hallucination Quote Verification:
 * A candidate quote is accepted ONLY if its whitespace-normalized form appears
 * literally verbatim inside the verified fetched source text.
 */
export function verifyQuoteAgainstSource(
  quote: string,
  sourceNormalizedText: string,
): boolean {
  const q = normalizeForMatch(quote);
  if (q.length < 18) return false;
  const hay = normalizeForMatch(sourceNormalizedText);
  return hay.includes(q);
}

function normalizeForMatch(s: string): string {
  return s
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function containsComplianceViolation(text: string): string | null {
  for (const pat of PROMPT_INJECTION_PATTERNS) {
    if (pat.test(text)) {
      return `Potential prompt-injection phrase detected: ${pat.source}`;
    }
  }
  for (const pat of PII_PATTERNS) {
    if (pat.test(text)) {
      return "Potential private individual PII (SSN-like number) detected.";
    }
  }
  return null;
}

/**
 * Selects high-signal verbatim sentences from a verified source that overlap
 * strongly with the target market's question terms and contain concrete facts/numbers.
 */
export function extractVerifiedVerbatimQuotes(
  normalizedText: string,
  questionKeywords: string[],
  maxQuotes = 2,
): string[] {
  const rawSentences = normalizedText
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter((s) => s.length >= 35 && s.length <= 280);

  const kwSet = new Set(questionKeywords.map((k) => k.toLowerCase()));
  const scored: Array<{ sentence: string; score: number }> = [];

  for (const sentence of rawSentences.slice(0, 400)) {
    if (/^CSV time series|^JSON array/i.test(sentence)) continue;
    if (containsComplianceViolation(sentence)) continue;
    const words = sentence
      .toLowerCase()
      .replace(/[^a-z0-9.%$-]+/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 3);

    let overlap = 0;
    for (const w of new Set(words)) {
      if (kwSet.has(w)) overlap += 1;
    }
    const hasNumber = /\b\d+(?:\.\d+)?(?:%|bps|bn|m|k|million|billion|trillion)?\b/i.test(
      sentence,
    );
    const hasDate = extractDateFromText(sentence) !== null;
    const score = overlap * 2 + (hasNumber ? 1.5 : 0) + (hasDate ? 1.0 : 0);

    if (score >= 2.0 && verifyQuoteAgainstSource(sentence, normalizedText)) {
      scored.push({ sentence, score });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  const picked: string[] = [];
  for (const item of scored) {
    if (picked.length >= maxQuotes) break;
    if (!picked.some((p) => p.toLowerCase() === item.sentence.toLowerCase())) {
      picked.push(item.sentence);
    }
  }

  // Fallback for structured CSV/JSON primary feeds that lack prose sentences:
  // capture the latest literal data row/record directly from normalizedText.
  if (picked.length === 0) {
    const dataLines = normalizedText
      .split(/\n+/)
      .map((l) => l.trim())
      .filter(
        (l) =>
          l.length >= 18 &&
          l.length <= 220 &&
          /\d/.test(l) &&
          !/^CSV time series|^JSON array/.test(l),
      );
    const tailLine = dataLines[dataLines.length - 1];
    if (tailLine && verifyQuoteAgainstSource(tailLine, normalizedText)) {
      picked.push(tailLine);
    }
  }
  return picked;
}

export function extractQuantitativeMetrics(text: string): ExtractedMetric[] {
  const metrics: ExtractedMetric[] = [];
  const seen = new Set<string>();
  const patterns: Array<{ regex: RegExp; unit?: string }> = [
    {
      regex:
        /\b([A-Za-z][A-Za-z0-9\s-]{2,32}?)\s*(?:of|at|to|was|is|reached|rose to|fell to|:)\s*(-?\d+(?:\.\d+)?)\s*(%|percent|basis points|bps)\b/gi,
    },
    {
      regex:
        /\b([A-Za-z][A-Za-z0-9\s-]{2,32}?)\s*(?:of|at|to|was|is|reached|:)\s*(\$\s*\d+(?:,\d{3})*(?:\.\d+)?\s*(?:billion|million|trillion|B|M|T)?)\b/gi,
      unit: "USD",
    },
  ];

  for (const { regex, unit } of patterns) {
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      const label = (match[1] ?? "").replace(/\s+/g, " ").trim();
      const rawVal = (match[2] ?? "").trim();
      const matchedUnit = (match[3] ?? unit ?? "").trim() || undefined;
      const key = `${label.toLowerCase()}|${rawVal}`;
      if (!label || seen.has(key)) continue;
      seen.add(key);
      const numeric = Number(rawVal.replace(/[^0-9.-]/g, ""));
      metrics.push({
        label,
        value: matchedUnit && !rawVal.includes(matchedUnit) ? `${rawVal} ${matchedUnit}` : rawVal,
        numericValue: Number.isFinite(numeric) ? numeric : undefined,
        unit: matchedUnit,
      });
      if (metrics.length >= 10) return metrics;
    }
  }
  return metrics;
}

export interface PrefetchedResponse {
  status: number;
  url: string;
  contentType: string;
  lastModified: string | null;
  bytes: Uint8Array;
}

export async function verifyAndFetchSource(opts: {
  raw: RawHarvestedSource;
  questionKeywords: string[];
  userAgent: string;
  timeoutMs: number;
  fetchFn?: typeof fetch;
  httpClient?: ResilientHttpClient;
  prefetched?: PrefetchedResponse;
}): Promise<VerifiedSource | null> {
  if (isPrivateOrUnsafeHost(opts.raw.url)) {
    return null;
  }

  let canonicalInput: string;
  try {
    canonicalInput = canonicalizeUrl(opts.raw.url);
  } catch {
    return null;
  }

  const method = opts.raw.requestMethod ?? "GET";

  try {
    let status: number;
    let finalUrl: string;
    let contentType: string;
    let lastModified: string | null;
    let rawBuffer: Uint8Array;

    if (opts.prefetched) {
      status = opts.prefetched.status;
      finalUrl = opts.prefetched.url
        ? canonicalizeUrl(opts.prefetched.url)
        : canonicalInput;
      contentType = (opts.prefetched.contentType || "text/plain").toLowerCase();
      lastModified = opts.prefetched.lastModified;
      rawBuffer = opts.prefetched.bytes;
    } else {
      const headers: Record<string, string> = {
        "User-Agent": opts.userAgent,
        Accept:
          "text/html,application/xhtml+xml,application/json,text/csv,text/plain,application/xml,application/pdf;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
        ...(opts.raw.requestHeaders ?? {}),
      };

      let res: Response;
      if (opts.httpClient) {
        res = await opts.httpClient.fetch(canonicalInput, {
          method,
          redirect: "follow",
          body: opts.raw.requestBody,
          headers,
          timeoutMs: opts.timeoutMs,
        });
      } else {
        const fetchFn = opts.fetchFn ?? ((...args) => fetch(...args));
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
        try {
          res = await fetchFn(canonicalInput, {
            method,
            redirect: "follow",
            signal: controller.signal,
            body: opts.raw.requestBody,
            headers,
          });
        } finally {
          clearTimeout(timer);
        }
      }

      if (!res.ok) {
        return null;
      }

      status = res.status;
      finalUrl = res.url ? canonicalizeUrl(res.url) : canonicalInput;
      contentType = (res.headers.get("content-type") ?? "text/plain").toLowerCase();
      lastModified = res.headers.get("last-modified");
      rawBuffer = new Uint8Array(await res.arrayBuffer());
    }

    if (status < 200 || status >= 300) return null;
    if (isPrivateOrUnsafeHost(finalUrl)) return null;
    if (rawBuffer.byteLength === 0) return null;

    // Limit in-memory processing to 5 MiB per fetched source.
    const capped =
      rawBuffer.byteLength > 5 * 1024 * 1024
        ? rawBuffer.slice(0, 5 * 1024 * 1024)
        : rawBuffer;
    const sha256 = crypto.createHash("sha256").update(capped).digest("hex");

    const isPdf =
      contentType.includes("application/pdf") ||
      (capped.byteLength >= 4 &&
        capped[0] === 0x25 &&
        capped[1] === 0x50 &&
        capped[2] === 0x44 &&
        capped[3] === 0x46);

    let extractedText = "";
    let attachmentCandidate: VerifiedSource["attachmentCandidate"] = null;

    if (isPdf) {
      const fallbackText = normalizeWhitespace(
        [opts.raw.title, opts.raw.rawText ?? "", opts.raw.snippet ?? ""].join("\n"),
      );
      extractedText =
        fallbackText ||
        `Verified PDF document at ${finalUrl} (${capped.byteLength} bytes).`;
      if (capped.byteLength <= 2 * 1024 * 1024) {
        attachmentCandidate = {
          filename: sanitizeFilename(`${opts.raw.title || "source"}.pdf`),
          contentType: "application/pdf",
          data: capped,
        };
      }
    } else {
      const decoded = new TextDecoder("utf-8", { fatal: false }).decode(capped);
      // Guard against HTML error pages disguised as 200 OK JSON/CSV API responses.
      const looksHtml = /^\s*(?:<!doctype\s+html|<html\b)/i.test(decoded);
      if (looksHtml && (contentType.includes("json") || contentType.includes("csv"))) {
        return null;
      }

      if (contentType.includes("html") || looksHtml) {
        extractedText = stripHtmlToText(decoded);
      } else if (contentType.includes("json")) {
        extractedText = normalizeJsonToReadableText(decoded);
      } else if (
        contentType.includes("csv") ||
        finalUrl.toLowerCase().includes(".csv")
      ) {
        extractedText = normalizeCsvTailToReadableText(decoded);
      } else {
        extractedText = normalizeWhitespace(decoded);
      }
    }

    // For structured API adapters that already parsed exact facts/deltas from the fetched body,
    // prepend the verified summary ONLY if the live response actually passed HTTP 2xx + SHA-256.
    if (opts.raw.rawText) {
      const cleanSummary = normalizeWhitespace(opts.raw.rawText);
      if (cleanSummary.length >= 20) {
        extractedText =
          extractedText.length < 40
            ? cleanSummary
            : `${cleanSummary}\n${extractedText}`;
      }
    }
    if (extractedText.length < 30) return null;

    const violation = containsComplianceViolation(extractedText.slice(0, 12_000));
    if (violation) return null;

    const host = new URL(finalUrl).hostname.toLowerCase();
    const isHardDomain = HARD_TO_FETCH_DOMAINS.some(
      (d) => host === d || host.endsWith(`.${d}`),
    );
    const hasAntiBotText =
      /enable javascript|cloudflare|captcha|access denied|subscribe to continue|sign in to read/i.test(
        extractedText.slice(0, 1500),
      );

    // POST endpoints (such as Hyperliquid /info) cannot be opened via basic HTTP GET by the judge;
    // always ship a verified plain-text excerpt attachment alongside the SHA-256 hash.
    const isPostEndpoint = method === "POST";
    const judgeFetchable =
      !isPostEndpoint &&
      !isHardDomain &&
      !hasAntiBotText &&
      (isPdf || extractedText.length >= 160);
    const needsExcerptAndAttachment =
      isPostEndpoint ||
      !judgeFetchable ||
      contentType.includes("csv") ||
      contentType.includes("json") ||
      contentType.includes("xml");

    const judgeFetchability: JudgeFetchabilityReport = {
      fetchable: judgeFetchable,
      httpStatus: status,
      contentType,
      visibleTextLength: extractedText.length,
      isPdf,
      blockedReason: isPostEndpoint
        ? "POST JSON-RPC endpoint requires verified excerpt attachment for basic-GET judge"
        : isHardDomain
          ? `Domain ${host} commonly blocks basic HTTP fetch`
          : hasAntiBotText
            ? "Response contains JS/login/paywall interstitial markers"
            : null,
      needsExcerptAndAttachment,
    };

    const quotes = extractVerifiedVerbatimQuotes(
      extractedText,
      opts.questionKeywords,
      2,
    );
    const hasPrimaryMetrics = (opts.raw.structuredMetrics ?? []).length > 0;
    const metrics = deduplicateMetrics(
      hasPrimaryMetrics
        ? [...(opts.raw.structuredMetrics ?? [])]
        : [
            ...extractCsvLatestMetrics(extractedText, contentType, finalUrl),
            ...extractQuantitativeMetrics(extractedText.slice(0, 25_000)),
          ],
    ).slice(0, 10);

    const fetchedAt = new Date().toISOString();
    const publishedAt =
      opts.raw.publishedAt ??
      extractDateFromText(extractedText.slice(0, 4000)) ??
      normalizeHeaderDate(lastModified);

    const relevanceScore = computeKeywordRelevance(
      `${opts.raw.title} ${extractedText.slice(0, 8000)}`,
      opts.questionKeywords,
    );

    if (!attachmentCandidate && needsExcerptAndAttachment && extractedText.length >= 60) {
      const summaryBody = [
        `Canonical URL: ${finalUrl}`,
        `HTTP Method: ${method}`,
        `Fetched At (UTC): ${fetchedAt}`,
        `Published At (UTC): ${publishedAt ?? "unspecified"}`,
        `SHA-256: ${sha256}`,
        `Title: ${opts.raw.title}`,
        "",
        "--- VERIFIED EXCERPT ---",
        extractedText.slice(0, 6000),
      ].join("\n");
      attachmentCandidate = {
        filename: sanitizeFilename(`${opts.raw.title || "verified-source"}.txt`),
        contentType: "text/plain",
        data: new TextEncoder().encode(summaryBody),
      };
    }

    return {
      originalUrl: opts.raw.url,
      canonicalUrl: finalUrl,
      title: opts.raw.title || host,
      sourceCategory: opts.raw.sourceCategory,
      publishedAt,
      fetchedAt,
      httpStatus: status,
      contentType,
      contentSha256: sha256,
      normalizedText: extractedText.slice(0, 40_000),
      verifiedQuotes: quotes,
      structuredMetrics: metrics,
      authorityScore: opts.raw.authorityScore ?? defaultAuthorityForHost(host),
      relevanceScore,
      judgeFetchability,
      attachmentCandidate,
    };
  } catch {
    return null;
  }
}

function deduplicateMetrics(list: ExtractedMetric[]): ExtractedMetric[] {
  const out: ExtractedMetric[] = [];
  const seen = new Set<string>();
  for (const m of list) {
    const key = `${m.label.toLowerCase()}|${m.numericValue ?? m.value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(m);
  }
  return out;
}

function normalizeHeaderDate(headerVal: string | null): string | null {
  if (!headerVal) return null;
  const parsed = Date.parse(headerVal);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toISOString();
}

export function normalizeJsonToReadableText(rawJson: string): string {
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (Array.isArray(parsed) && parsed.length > 20) {
      const tail = parsed.slice(-20);
      return normalizeWhitespace(
        `JSON array (${parsed.length} entries; showing latest 20):\n${JSON.stringify(tail, null, 2)}`,
      ).slice(0, 30_000);
    }
    return normalizeWhitespace(JSON.stringify(parsed, null, 2)).slice(0, 30_000);
  } catch {
    return normalizeWhitespace(rawJson).slice(0, 30_000);
  }
}

export function normalizeCsvTailToReadableText(rawCsv: string): string {
  const lines = rawCsv
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.endsWith(",."));
  if (lines.length <= 26) {
    return normalizeWhitespace(lines.join("\n")).slice(0, 30_000);
  }
  const header = lines[0]!;
  const tail = lines.slice(-25);
  return normalizeWhitespace(
    `CSV time series (${lines.length - 1} rows; header + latest 25 rows):\n${header}\n${tail.join("\n")}`,
  ).slice(0, 30_000);
}

function extractCsvLatestMetrics(
  extractedText: string,
  contentType: string,
  finalUrl: string,
): ExtractedMetric[] {
  if (!contentType.includes("csv") && !finalUrl.toLowerCase().includes(".csv")) {
    return [];
  }
  const lines = extractedText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.includes(",") && !l.startsWith("CSV time series"));
  if (lines.length < 2) return [];
  const headerCols = lines[0]!.split(",").map((c) => c.trim());
  const lastCols = lines[lines.length - 1]!.split(",").map((c) => c.trim());
  const prevCols =
    lines.length >= 3 ? lines[lines.length - 2]!.split(",").map((c) => c.trim()) : null;
  if (headerCols.length < 2 || lastCols.length < 2) return [];
  const dateStr = lastCols[0]!;
  const seriesName = headerCols[1]!;
  const rawVal = lastCols[1]!;
  const num = Number(rawVal);
  if (!Number.isFinite(num)) return [];
  const prevNum = prevCols && prevCols.length >= 2 ? Number(prevCols[1]!) : NaN;
  const delta = Number.isFinite(prevNum) ? Math.round((num - prevNum) * 10_000) / 10_000 : undefined;
  const deltaPercent =
    Number.isFinite(prevNum) && prevNum !== 0
      ? Math.round(((num - prevNum) / Math.abs(prevNum)) * 10_000) / 100
      : undefined;
  const isRateSeries = /rate|funds|yield|unrate|dgs|sofr|effr|t10y/i.test(seriesName);
  const validIso = /^\d{4}-\d{2}-\d{2}$/.test(dateStr);
  return [
    {
      label: seriesName,
      value: isRateSeries ? `${rawVal}%` : rawVal,
      numericValue: num,
      previousValue: Number.isFinite(prevNum) ? prevNum : undefined,
      delta,
      deltaPercent,
      unit: isRateSeries ? "%" : undefined,
      date: validIso ? dateStr : undefined,
      observedAtUtc: validIso ? `${dateStr}T00:00:00Z` : undefined,
    },
  ];
}

export function computeKeywordRelevance(
  text: string,
  keywords: string[],
): number {
  if (keywords.length === 0) return 0.5;
  const lower = text.toLowerCase();
  let matched = 0;
  for (const kw of keywords) {
    if (lower.includes(kw.toLowerCase())) {
      matched += 1;
    }
  }
  return Math.min(1, matched / Math.max(1, Math.min(keywords.length, 6)));
}

export function defaultAuthorityForHost(host: string): number {
  if (
    host.endsWith(".gov") ||
    host.endsWith(".mil") ||
    host.endsWith(".edu") ||
    host.includes("ecb.europa.eu") ||
    host.includes("federalreserve.gov") ||
    host.includes("treasury.gov") ||
    host.includes("sec.gov") ||
    host.includes("bls.gov") ||
    host.includes("congress.gov") ||
    host.includes("worldbank.org") ||
    host.includes("imf.org")
  ) {
    return 0.97;
  }
  if (
    host.includes("fred.stlouisfed.org") ||
    host.includes("arxiv.org") ||
    host.includes("llama.fi") ||
    host.includes("api.binance.com") ||
    host.includes("api.hyperliquid.xyz") ||
    host.includes("coingecko.com") ||
    host.includes("gamma-api.polymarket.com") ||
    host.includes("api.github.com") ||
    host.includes("github.com") ||
    host.includes("raw.githubusercontent.com") ||
    host.includes("reuters.com") ||
    host.includes("apnews.com")
  ) {
    return 0.90;
  }
  return 0.72;
}

function sanitizeFilename(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/-\./g, ".")
    .replace(/^-|-$/g, "")
    .slice(0, 64);
  return cleaned || "evidence.txt";
}
