import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { EntryState, EvidenceLimits, Submission } from "@gensyn-ai/gensyn-delphi-sdk";
import type { MinerConfig } from "../config.js";
import type {
  CompetitionMarket,
  ComposedEvidence,
  EvidenceDirection,
  RawHarvestedSource,
  SourceCategory,
  VerifiedSource,
} from "../types.js";
import {
  classifySubmissionError,
  type DelphiEvidenceAdapter,
} from "../client/delphi-adapter.js";
import {
  computeJitteredBackoffMs,
  type ResilientHttpClient,
} from "../client/rate-limiter.js";
import type { SubmissionLedger } from "../storage/ledger.js";
import type { TelemetryLogger } from "../observability/telemetry.js";
import { extractQuestionKeywords } from "./harvester.js";
import {
  canonicalizeUrl,
  containsComplianceViolation,
  detectJudgeSteeringViolation,
  detectNonFactualOrNoChangeClaim,
  isPrivateOrUnsafeHost,
  verifyAndFetchSource,
  verifyQuoteAgainstSource,
} from "./verifier.js";
import {
  buildDeterministicIdempotencyKey,
  evaluateAndComposeEvidence,
  type ScoutCatalystEstimateHint,
} from "./evaluator.js";
import { checkEvidenceDeduplication } from "./dedup.js";
import {
  computeCanonicalUrlHash,
  computeFactHash,
  computeSimHash64,
} from "./quality-scorer.js";

export const INBOX_SCHEMA_VERSION = "delphi-scout-candidate/1" as const;
export const INBOX_SIMHASH_MAX_HAMMING = 5;
export const INBOX_CUTOFF_BUFFER_MS = 15 * 60_000;
export const INBOX_MAX_SLOTS_PER_MARKET = 3;
export const MAX_SCOUT_SNIPPET_CHARS = 600;
export const MIN_SCOUT_SNIPPET_CHARS = 25;
export const MAX_SCOUT_SNIPPET_SENTENCES = 4;
export const MAX_SCOUT_WHY_CHARS = 600;
export const MAX_OUTGOING_NOTE_CHARS = 1200;
export const MAX_SUBMISSION_TOTAL_ITEMS = 3;

export const DISALLOWED_PREDICTION_MARKET_HOSTS = [
  "polymarket.com",
  "kalshi.com",
  "metaculus.com",
  "manifold.markets",
  "predictit.org",
] as const;

const ALLOWED_SOURCE_CATEGORIES: [SourceCategory, ...SourceCategory[]] = [
  "market_data_source",
  "official_filing",
  "central_bank_macro",
  "treasury_fiscal",
  "academic_paper",
  "onchain_protocol",
  "exchange_market",
  "prediction_market",
  "code_release",
  "primary_news",
  "public_api",
];

/**
 * Social/shortener hosts rejected as primary evidence URLs because Delphi's basic-HTTP
 * judge cannot reliably fetch them without a browser/login (per Grok-8x playbook).
 */
export const DISALLOWED_SOCIAL_HOSTS = [
  "x.com",
  "twitter.com",
  "t.co",
  "fxtwitter.com",
  "vxtwitter.com",
  "fixupx.com",
  "xcancel.com",
  "reddit.com",
  "redd.it",
] as const;

const isValidIsoTimestamp = (s: string): boolean => Number.isFinite(Date.parse(s));

const ExtractedMetricSchema = z.object({
  label: z.string().trim().min(1).max(160),
  value: z.string().trim().min(1).max(160),
  numericValue: z.number().finite().optional(),
  previousValue: z.number().finite().optional(),
  delta: z.number().finite().optional(),
  deltaPercent: z.number().finite().optional(),
  unit: z.string().trim().max(64).optional(),
  date: z.string().trim().max(32).optional(),
  observedAtUtc: z
    .string()
    .trim()
    .refine(isValidIsoTimestamp, "observedAtUtc must be a valid ISO timestamp")
    .optional(),
});

const ScoutSourceSchema = z.object({
  url: z.string().trim().url(),
  primaryUrl: z.string().trim().url().optional(),
  title: z.string().trim().min(3).max(300),
  sourceCategory: z.enum(ALLOWED_SOURCE_CATEGORIES),
  publishedAt: z
    .string()
    .trim()
    .refine(isValidIsoTimestamp, "publishedAt must be a valid ISO timestamp")
    .nullable()
    .optional(),
  snippet: z.string().trim().min(1).max(2000).optional(),
  rawText: z.string().max(20_000).optional(),
  structuredMetrics: z.array(ExtractedMetricSchema).max(10).optional(),
  requestMethod: z.enum(["GET", "POST"]).optional().default("GET"),
  requestBody: z.string().max(8000).optional(),
  requestHeaders: z.record(z.string()).optional(),
});

export const ScoutInboxCandidateSchema = z.object({
  schema: z.literal(INBOX_SCHEMA_VERSION),
  scout: z.number().int().min(1).max(8),
  vertical: z.string().trim().min(1).max(64),
  capturedAt: z
    .string()
    .trim()
    .refine(isValidIsoTimestamp, "capturedAt must be a valid ISO timestamp"),
  marketAddress: z
    .string()
    .trim()
    .regex(/^0x[a-fA-F0-9]{40}$/, "marketAddress must be a 42-char 0x hex EVM address"),
  marketQuestion: z.string().trim().min(10).max(500),
  baselineYes: z.number().gt(0).lt(1),
  proposedDirection: z.enum(["YES", "NO"]),
  priority: z.number().finite().optional(),
  whyHighKl: z.string().trim().min(10).max(1200),
  primaryUrl: z.string().trim().url().optional(),
  additionalUrls: z.array(z.string().trim().url()).max(2).optional(),
  source: ScoutSourceSchema,
  radar: z
    .object({
      xUrl: z.string().trim().url().optional(),
      note: z.string().trim().max(500).optional(),
    })
    .optional(),
  verify: z
    .object({
      canonicalUrl: z.string().trim().url().optional(),
      httpStatus: z.number().int().optional(),
      contentSha256: z.string().optional(),
      authorityScore: z.number().optional(),
      judgeFetchable: z.boolean().optional(),
      quote: z.string().optional(),
    })
    .optional(),
  estimate: z
    .object({
      priorYes: z.number().optional(),
      posteriorYes: z.number().optional(),
      deltaP: z.number().optional(),
      klNats: z.number().finite().optional(),
      requiredKl: z.number().optional(),
      inSweetSpot: z.boolean().optional(),
      qualityFloorCleared: z.boolean().optional(),
      duplicate: z.boolean().optional(),
    })
    .optional(),
});

export type ScoutInboxCandidate = z.infer<typeof ScoutInboxCandidateSchema>;

export type InboxAcceptedCode =
  | "ACCEPTED_SUBMITTED"
  | "ACCEPTED_DRY_RUN"
  | "ACCEPTED_DLQ_ENQUEUED";

export type InboxRejectionCode =
  | "INVALID_JSON"
  | "SCHEMA_VALIDATION_FAILED"
  | "COMPLIANCE_VIOLATION"
  | "JUDGE_STEERING_VIOLATION"
  | "FACTUAL_CONCISENESS_VIOLATION"
  | "DISALLOWED_PREDICTION_MARKET_SOURCE"
  | "DISALLOWED_SOCIAL_PRIMARY_URL"
  | "UNSAFE_OR_PRIVATE_URL"
  | "MARKET_NOT_FOUND"
  | "MARKET_NOT_OPEN"
  | "MARKET_CUTOFF_TOO_CLOSE"
  | "MARKET_SLOT_CAP_REACHED"
  | "OPPOSING_STANCE_BLOCKED"
  | "URL_VERIFICATION_FAILED"
  | "NOT_JUDGE_FETCHABLE"
  | "DIRECTION_MISMATCH"
  | "COMPOSITION_FAILED"
  | "KL_BELOW_THRESHOLD"
  | "DUPLICATE_SIMHASH"
  | "DUPLICATE_CONTENT_HASH"
  | "DUPLICATE_CANONICAL_URL"
  | "DUPLICATE_FACT_HASH"
  | "DUPLICATE_FACT_FINGERPRINT"
  | "DUPLICATE_SEMANTIC"
  | "QUALITY_BELOW_THRESHOLD"
  | "SUBMISSION_FAILED";

export type InboxReasonCode = InboxAcceptedCode | InboxRejectionCode;

export interface InboxReceipt {
  status: "accepted" | "rejected";
  reasonCode: InboxReasonCode;
  detail: string;
  processedAt: string;
  dryRun: boolean;
  sourceFile: string;
  movedTo: string | null;
  scout?: number;
  vertical?: string;
  marketAddress?: string;
  marketQuestion?: string;
  direction?: EvidenceDirection;
  canonicalUrl?: string;
  links?: string[];
  radarXUrl?: string | null;
  priorYes?: number;
  posteriorYes?: number;
  deltaP?: number;
  klNats?: number;
  requiredKl?: number;
  inSweetSpot?: boolean;
  qualityScore?: number;
  simhash64?: string;
  contentSha256?: string;
  submissionId?: string;
  idempotencyKey?: string;
}

export interface InboxItemResult {
  fileName: string;
  status: "accepted" | "rejected";
  reasonCode: InboxReasonCode;
  detail: string;
  movedPath: string | null;
  receiptPath: string | null;
  receipt: InboxReceipt;
}

export interface InboxQueueStats {
  inboxDir: string;
  pending: number;
  accepted: number;
  rejected: number;
}

export interface InboxProcessReport {
  inboxDir: string;
  dryRun: boolean;
  startedAt: string;
  finishedAt: string;
  pendingFound: number;
  processed: number;
  accepted: number;
  rejected: number;
  deferred: number;
  sourcesVerified: number;
  submissionsAttempted: number;
  submissionsSucceeded: number;
  submissionsFailed: number;
  dlqEnqueued: number;
  dedupRejected: number;
  klRejected: number;
  qualityRejected: number;
  items: InboxItemResult[];
}

export interface InboxDirPaths {
  root: string;
  pending: string;
  accepted: string;
  rejected: string;
  auditLog: string;
}

export function getInboxDirPaths(inboxDir: string): InboxDirPaths {
  const root = path.resolve(inboxDir);
  return {
    root,
    pending: path.join(root, "pending"),
    accepted: path.join(root, "accepted"),
    rejected: path.join(root, "rejected"),
    auditLog: path.join(root, "inbox-audit.jsonl"),
  };
}

export function ensureInboxDirs(inboxDir: string): InboxDirPaths {
  const dirs = getInboxDirPaths(inboxDir);
  fs.mkdirSync(dirs.pending, { recursive: true });
  fs.mkdirSync(dirs.accepted, { recursive: true });
  fs.mkdirSync(dirs.rejected, { recursive: true });
  return dirs;
}

function isCandidateJsonFile(fileName: string): boolean {
  if (!fileName || fileName.startsWith(".")) return false;
  if (!fileName.toLowerCase().endsWith(".json")) return false;
  if (fileName.toLowerCase().endsWith(".receipt.json")) return false;
  return true;
}

export function listPendingInboxFiles(inboxDir: string): string[] {
  const dirs = getInboxDirPaths(inboxDir);
  if (!fs.existsSync(dirs.pending)) return [];
  return fs
    .readdirSync(dirs.pending, { withFileTypes: true })
    .filter((entry) => entry.isFile() && isCandidateJsonFile(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

type PendingInboxCandidate =
  | { fileName: string; candidate: ScoutInboxCandidate }
  | { fileName: string; reasonCode: "INVALID_JSON" | "SCHEMA_VALIDATION_FAILED"; detail: string };

function readPendingInboxCandidate(pendingDir: string, fileName: string): PendingInboxCandidate {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(pendingDir, fileName), "utf8"));
  } catch (err) {
    return {
      fileName,
      reasonCode: "INVALID_JSON",
      detail: `Failed to parse candidate JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const parsed = ScoutInboxCandidateSchema.safeParse(raw);
  if (parsed.success) return { fileName, candidate: parsed.data };

  const issues = parsed.error.issues
    .slice(0, 4)
    .map((i) => `${i.path.join(".") || "root"}: ${i.message}`)
    .join("; ");
  return {
    fileName,
    reasonCode: "SCHEMA_VALIDATION_FAILED",
    detail: `Candidate failed schema ${INBOX_SCHEMA_VERSION}: ${issues}`,
  };
}

function compareInboxCandidates(a: PendingInboxCandidate, b: PendingInboxCandidate): number {
  if (!("candidate" in a)) return "candidate" in b ? 1 : 0;
  if (!("candidate" in b)) return -1;
  const priorityDiff = (b.candidate.priority ?? 0) - (a.candidate.priority ?? 0);
  if (priorityDiff !== 0) return priorityDiff;

  const aKl = a.candidate.estimate?.klNats ?? -Infinity;
  const bKl = b.candidate.estimate?.klNats ?? -Infinity;
  return aKl === bKl ? 0 : aKl > bKl ? -1 : 1;
}

export function getInboxQueueStats(inboxDir: string): InboxQueueStats {
  const dirs = getInboxDirPaths(inboxDir);
  const countDir = (dirPath: string): number => {
    if (!fs.existsSync(dirPath)) return 0;
    try {
      return fs
        .readdirSync(dirPath, { withFileTypes: true })
        .filter((e) => e.isFile() && isCandidateJsonFile(e.name)).length;
    } catch {
      return 0;
    }
  };
  return {
    inboxDir: dirs.root,
    pending: countDir(dirs.pending),
    accepted: countDir(dirs.accepted),
    rejected: countDir(dirs.rejected),
  };
}

export function isDisallowedSocialPrimaryUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase();
    return DISALLOWED_SOCIAL_HOSTS.some(
      (blocked) => host === blocked || host.endsWith(`.${blocked}`),
    );
  } catch {
    return true;
  }
}

export function isPredictionMarketUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase();
    return DISALLOWED_PREDICTION_MARKET_HOSTS.some(
      (pmHost) => host === pmHost || host.endsWith(`.${pmHost}`),
    );
  } catch {
    return false;
  }
}

export type NonSteeringConcisenessResult =
  | { ok: true }
  | {
      ok: false;
      reasonCode:
        | "JUDGE_STEERING_VIOLATION"
        | "FACTUAL_CONCISENESS_VIOLATION"
        | "DISALLOWED_PREDICTION_MARKET_SOURCE";
      detail: string;
    };

/**
 * Enforces Gensyn Delphi sponsor integrity & quality rules:
 * 1. Zero judge-steering / verdict-directing / probability-prescribing language.
 * 2. Concise single-fact discipline (rejects bloated multi-paragraph dumps and
 *    zero-information 'nothing changed' / already-priced boilerplate).
 * 3. Rejects other prediction-market odds as primary evidence unless the market
 *    question itself is explicitly about that prediction market.
 */
export function checkCandidateNonSteeringAndConciseness(opts: {
  candidate: ScoutInboxCandidate;
  effectivePrimaryUrl: string;
  additionalUrls?: string[];
  marketQuestion?: string;
}): NonSteeringConcisenessResult {
  const { candidate, effectivePrimaryUrl } = opts;
  const additionalUrls = opts.additionalUrls ?? [];
  const question = opts.marketQuestion ?? candidate.marketQuestion;

  // 1. Strict anti-steering check across all scout-authored text fields
  const fieldsToScan: Array<[string, string | undefined]> = [
    ["whyHighKl", candidate.whyHighKl],
    ["source.title", candidate.source.title],
    ["source.snippet", candidate.source.snippet],
    ["source.rawText", candidate.source.rawText],
  ];
  for (const metric of candidate.source.structuredMetrics ?? []) {
    fieldsToScan.push([`metric.${metric.label}`, `${metric.label}: ${metric.value}`]);
  }

  for (const [fieldName, text] of fieldsToScan) {
    if (!text) continue;
    const steeringHit = detectJudgeSteeringViolation(text);
    if (steeringHit) {
      return {
        ok: false,
        reasonCode: "JUDGE_STEERING_VIOLATION",
        detail: `${fieldName}: ${steeringHit}`,
      };
    }
  }

  // 2. Reject other prediction-market odds as primary evidence (pays $0 per Gensyn rules)
  const questionNamesPredictionMarket =
    /\b(polymarket|kalshi|metaculus|manifold|predictit)\b/i.test(question);
  if (!questionNamesPredictionMarket) {
    if (
      candidate.source.sourceCategory === "prediction_market" ||
      isPredictionMarketUrl(effectivePrimaryUrl) ||
      additionalUrls.some(isPredictionMarketUrl)
    ) {
      return {
        ok: false,
        reasonCode: "DISALLOWED_PREDICTION_MARKET_SOURCE",
        detail:
          "Odds from other prediction markets earn $0 under Gensyn Delphi rules; cite a primary factual source instead.",
      };
    }
  }

  // 3. Reject zero-information 'nothing changed' / already-priced claims
  for (const [fieldName, text] of [
    ["whyHighKl", candidate.whyHighKl],
    ["source.title", candidate.source.title],
    ["source.snippet", candidate.source.snippet],
  ] as Array<[string, string | undefined]>) {
    if (!text) continue;
    const noChangeHit = detectNonFactualOrNoChangeClaim(text);
    if (noChangeHit) {
      return {
        ok: false,
        reasonCode: "FACTUAL_CONCISENESS_VIOLATION",
        detail: `${fieldName}: ${noChangeHit}`,
      };
    }
  }

  // 4. Enforce single-fact conciseness (no walls of text or vague fluff)
  if (candidate.whyHighKl.trim().length > MAX_SCOUT_WHY_CHARS) {
    return {
      ok: false,
      reasonCode: "FACTUAL_CONCISENESS_VIOLATION",
      detail: `whyHighKl exceeds concise limit (${candidate.whyHighKl.trim().length} > ${MAX_SCOUT_WHY_CHARS} chars); submit one concise verified fact.`,
    };
  }

  if (candidate.source.snippet !== undefined) {
    const cleanSnippet = candidate.source.snippet.replace(/\s+/g, " ").trim();
    if (cleanSnippet.length < MIN_SCOUT_SNIPPET_CHARS) {
      return {
        ok: false,
        reasonCode: "FACTUAL_CONCISENESS_VIOLATION",
        detail: `source.snippet is too vague/short (${cleanSnippet.length} < ${MIN_SCOUT_SNIPPET_CHARS} chars) to serve as a verifiable sourced fact.`,
      };
    }
    if (cleanSnippet.length > MAX_SCOUT_SNIPPET_CHARS) {
      return {
        ok: false,
        reasonCode: "FACTUAL_CONCISENESS_VIOLATION",
        detail: `source.snippet exceeds concise single-fact limit (${cleanSnippet.length} > ${MAX_SCOUT_SNIPPET_CHARS} chars); judge reads the first concise fact, not long dumps.`,
      };
    }
    const sentenceCount = candidate.source.snippet
      .split(/(?<=[.!?])\s+|\n+/)
      .map((s) => s.trim())
      .filter(Boolean).length;
    if (sentenceCount > MAX_SCOUT_SNIPPET_SENTENCES) {
      return {
        ok: false,
        reasonCode: "FACTUAL_CONCISENESS_VIOLATION",
        detail: `source.snippet contains ${sentenceCount} sentences/lines (max ${MAX_SCOUT_SNIPPET_SENTENCES}); keep evidence to one concise sourced fact.`,
      };
    }
  }

  return { ok: true };
}

/**
 * Enforces Gensyn Delphi's 23 Nov 2026 submission limit of at most 3 total items
 * (note + links[] + files[] counted together).
 */
export function enforceSubmissionItemBudget(
  composed: ComposedEvidence,
): ComposedEvidence {
  const maxAttachments = composed.attachments.length > 0 ? 1 : 0;
  const maxLinks = Math.max(1, MAX_SUBMISSION_TOTAL_ITEMS - 1 - maxAttachments);
  const trimmedAttachments = composed.attachments.slice(0, maxAttachments);
  const trimmedLinks = composed.links.slice(0, maxLinks);

  if (
    trimmedLinks.length === composed.links.length &&
    trimmedAttachments.length === composed.attachments.length
  ) {
    return composed;
  }

  const idempotencyKey = buildDeterministicIdempotencyKey({
    marketAddress: composed.marketAddress,
    links: trimmedLinks,
    asOfDate: composed.asOfDate,
    direction: composed.direction,
  });

  return {
    ...composed,
    links: trimmedLinks,
    attachments: trimmedAttachments,
    idempotencyKey,
  };
}

export type PrimaryUrlResolution =
  | {
      ok: true;
      effectiveUrl: string;
      additionalUrls: string[];
      promotedFromSocialRadar: boolean;
      radarXUrl: string | null;
    }
  | {
      ok: false;
      reasonCode: "DISALLOWED_SOCIAL_PRIMARY_URL" | "UNSAFE_OR_PRIVATE_URL";
      detail: string;
    };

/**
 * Enforces the Grok-8x primary-source URL policy:
 * X/Twitter/t.co/Reddit URLs are NEVER permitted as primary evidence links unless
 * accompanied by a verifiable, non-social backing primary URL (in which case ONLY
 * the backing primary URL is verified and submitted, and the social URL stays radar-only).
 */
export function resolvePrimarySourceUrl(
  candidate: ScoutInboxCandidate,
): PrimaryUrlResolution {
  const sourceUrl = candidate.source.url.trim();
  const backingUrl = (candidate.source.primaryUrl ?? candidate.primaryUrl)?.trim() || null;
  let effectiveUrl = sourceUrl;
  let promotedFromSocialRadar = false;
  let radarXUrl = candidate.radar?.xUrl?.trim() ?? null;

  if (isDisallowedSocialPrimaryUrl(sourceUrl)) {
    if (!backingUrl) {
      return {
        ok: false,
        reasonCode: "DISALLOWED_SOCIAL_PRIMARY_URL",
        detail: `Primary source URL (${sourceUrl}) is a social/X/Twitter host without a verifiable non-social backing primary URL.`,
      };
    }
    if (isDisallowedSocialPrimaryUrl(backingUrl)) {
      return {
        ok: false,
        reasonCode: "DISALLOWED_SOCIAL_PRIMARY_URL",
        detail: `Backing primaryUrl (${backingUrl}) is also a disallowed social/X/Twitter host.`,
      };
    }
    if (isPrivateOrUnsafeHost(backingUrl)) {
      return {
        ok: false,
        reasonCode: "UNSAFE_OR_PRIVATE_URL",
        detail: `Backing primaryUrl (${backingUrl}) targets a private, local, or unsupported host.`,
      };
    }
    effectiveUrl = backingUrl;
    promotedFromSocialRadar = true;
    radarXUrl = radarXUrl ?? sourceUrl;
  } else if (isPrivateOrUnsafeHost(sourceUrl)) {
    return {
      ok: false,
      reasonCode: "UNSAFE_OR_PRIVATE_URL",
      detail: `Primary source URL (${sourceUrl}) targets a private, local, or unsupported host.`,
    };
  }

  const additionalUrls: string[] = [];
  for (const extra of candidate.additionalUrls ?? []) {
    const trimmed = extra.trim();
    if (isDisallowedSocialPrimaryUrl(trimmed)) {
      return {
        ok: false,
        reasonCode: "DISALLOWED_SOCIAL_PRIMARY_URL",
        detail: `Additional URL (${trimmed}) is a disallowed social/X/Twitter host.`,
      };
    }
    if (isPrivateOrUnsafeHost(trimmed)) {
      return {
        ok: false,
        reasonCode: "UNSAFE_OR_PRIVATE_URL",
        detail: `Additional URL (${trimmed}) targets a private, local, or unsupported host.`,
      };
    }
    additionalUrls.push(trimmed);
  }

  return {
    ok: true,
    effectiveUrl,
    additionalUrls,
    promotedFromSocialRadar,
    radarXUrl,
  };
}

function buildCollisionFreeStem(destDir: string, originalFileName: string): string {
  const baseNoExt = originalFileName.replace(/\.json$/i, "");
  const defaultFile = path.join(destDir, `${baseNoExt}.json`);
  const defaultReceipt = path.join(destDir, `${baseNoExt}.receipt.json`);
  if (!fs.existsSync(defaultFile) && !fs.existsSync(defaultReceipt)) {
    return baseNoExt;
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const suffix = crypto.randomBytes(3).toString("hex");
  return `${baseNoExt}.${stamp}-${suffix}`;
}

function atomicRenameFile(srcPath: string, destPath: string): void {
  try {
    fs.renameSync(srcPath, destPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== "EXDEV") throw err;
    const tmpDest = path.join(
      path.dirname(destPath),
      `.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}.move`,
    );
    fs.copyFileSync(srcPath, tmpDest);
    fs.renameSync(tmpDest, destPath);
    fs.unlinkSync(srcPath);
  }
}

function atomicWriteJsonFile(targetPath: string, payload: unknown): void {
  const dir = path.dirname(targetPath);
  const tmpPath = path.join(
    dir,
    `.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}.json`,
  );
  fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  fs.renameSync(tmpPath, targetPath);
}

/**
 * Atomically writes the structured receipt JSON first (temp + rename) and then
 * atomically moves the processed pending file into inbox/accepted/ or inbox/rejected/.
 */
export function atomicFinalizeInboxFile(opts: {
  inboxDir: string;
  pendingPath: string;
  fileName: string;
  receipt: InboxReceipt;
  moveFiles: boolean;
}): { movedPath: string | null; receiptPath: string | null; receipt: InboxReceipt } {
  const dirs = ensureInboxDirs(opts.inboxDir);
  if (!opts.moveFiles) {
    return {
      movedPath: null,
      receiptPath: null,
      receipt: { ...opts.receipt, movedTo: null },
    };
  }

  const destDir = opts.receipt.status === "accepted" ? dirs.accepted : dirs.rejected;
  const stem = buildCollisionFreeStem(destDir, opts.fileName);
  const destPath = path.join(destDir, `${stem}.json`);
  const receiptPath = path.join(destDir, `${stem}.receipt.json`);
  const finalReceipt: InboxReceipt = {
    ...opts.receipt,
    movedTo: destPath,
  };

  // Write receipt durably before moving the candidate file so readers never see an orphaned file.
  atomicWriteJsonFile(receiptPath, finalReceipt);
  atomicRenameFile(opts.pendingPath, destPath);

  try {
    fs.appendFileSync(dirs.auditLog, `${JSON.stringify(finalReceipt)}\n`, "utf8");
  } catch {
    // Audit JSONL append is best-effort; receipt file is authoritative.
  }

  return {
    movedPath: destPath,
    receiptPath,
    receipt: finalReceipt,
  };
}

function serializeComposedForDlq(composed: ComposedEvidence): {
  payloadJson: string;
  attachmentsJson: string;
} {
  const payload = {
    marketAddress: composed.marketAddress,
    marketQuestion: composed.marketQuestion,
    direction: composed.direction,
    asOfDate: composed.asOfDate,
    note: composed.note,
    links: composed.links,
    evaluation: composed.evaluation,
    qualityScore: composed.qualityScore,
    idempotencyKey: composed.idempotencyKey,
  };
  const attachments = composed.attachments.slice(0, 3).map((att) => ({
    filename: att.filename,
    contentType: att.contentType,
    dataBase64: Buffer.from(att.data).toString("base64"),
  }));
  return {
    payloadJson: JSON.stringify(payload),
    attachmentsJson: JSON.stringify(attachments),
  };
}

function consumesMarketSlot(sub: Submission, dryRun: boolean): boolean {
  if (dryRun) return true;
  const status = sub.status.trim().toLowerCase();
  if (status === "rejected" || status === "failed" || status === "unmatched") {
    return false;
  }
  if (status === "judged") {
    const verdict = sub.markets[0]?.verdict?.trim().toLowerCase() ?? "";
    return verdict === "accepted" || verdict === "dry_run_accepted";
  }
  return true;
}

function mapDedupMethodToReasonCode(
  method: string,
  reason: string,
): InboxRejectionCode {
  if (method === "opposing_stance") return "OPPOSING_STANCE_BLOCKED";
  if (method === "simhash_near_duplicate") return "DUPLICATE_SIMHASH";
  if (method === "canonical_url") return "DUPLICATE_CANONICAL_URL";
  if (method === "fact_fingerprint") return "DUPLICATE_FACT_FINGERPRINT";
  if (method === "semantic_similarity" || method === "llm_equivalence") {
    return "DUPLICATE_SEMANTIC";
  }
  if (/simhash/i.test(reason)) return "DUPLICATE_SIMHASH";
  if (/sha-?256/i.test(reason)) return "DUPLICATE_CONTENT_HASH";
  if (/canonical url/i.test(reason)) return "DUPLICATE_CANONICAL_URL";
  return "DUPLICATE_FACT_HASH";
}

export interface ScoutInboxAdapterDeps {
  config: MinerConfig;
  adapter: DelphiEvidenceAdapter;
  ledger: SubmissionLedger;
  telemetry?: TelemetryLogger;
  httpClient?: ResilientHttpClient;
  fetchFn?: typeof fetch;
  log?: (...args: unknown[]) => void;
  nowFn?: () => number;
}

export interface ProcessInboxOptions {
  markets?: CompetitionMarket[];
  entryStates?: Map<string, EntryState>;
  maxSubmissions?: number;
  limits?: EvidenceLimits | null;
  moveFiles?: boolean;
  signal?: AbortSignal;
}

/**
 * Single-writer file-based Inbox Adapter for the 8 Win-4 Grok Fast X-scouts.
 * Watches inbox/pending/*.json, runs strict schema + verify-url + SimHash64 (hamming <= 5) +
 * 3-slot/market cap + calibrated KL gate (>=0.015 in-band / >=0.0375 out-of-band), submits
 * solely via the single-writer DelphiEvidenceAdapter, and atomically moves processed files
 * to inbox/accepted/ or inbox/rejected/ with exact machine-readable reason codes.
 */
export class ScoutInboxAdapter {
  private readonly config: MinerConfig;
  private readonly adapter: DelphiEvidenceAdapter;
  private readonly ledger: SubmissionLedger;
  private readonly telemetry?: TelemetryLogger;
  private readonly httpClient?: ResilientHttpClient;
  private readonly fetchFn?: typeof fetch;
  private readonly log: (...args: unknown[]) => void;
  private readonly nowFn: () => number;

  constructor(deps: ScoutInboxAdapterDeps) {
    this.config = deps.config;
    this.adapter = deps.adapter;
    this.ledger = deps.ledger;
    this.telemetry = deps.telemetry;
    this.httpClient = deps.httpClient;
    this.fetchFn = deps.fetchFn;
    this.log = deps.log ?? console.log;
    this.nowFn = deps.nowFn ?? Date.now;
  }

  getInboxDir(): string {
    return this.config.inboxDir;
  }

  async processPending(opts: ProcessInboxOptions = {}): Promise<InboxProcessReport> {
    const startedAt = new Date(this.nowFn()).toISOString();
    const dirs = ensureInboxDirs(this.config.inboxDir);
    const pendingFiles = listPendingInboxFiles(dirs.root);
    const moveFiles = opts.moveFiles ?? true;

    const report: InboxProcessReport = {
      inboxDir: dirs.root,
      dryRun: this.config.dryRun,
      startedAt,
      finishedAt: startedAt,
      pendingFound: pendingFiles.length,
      processed: 0,
      accepted: 0,
      rejected: 0,
      deferred: 0,
      sourcesVerified: 0,
      submissionsAttempted: 0,
      submissionsSucceeded: 0,
      submissionsFailed: 0,
      dlqEnqueued: 0,
      dedupRejected: 0,
      klRejected: 0,
      qualityRejected: 0,
      items: [],
    };

    if (pendingFiles.length === 0) {
      report.finishedAt = new Date(this.nowFn()).toISOString();
      return report;
    }

    const maxSubmissions =
      opts.maxSubmissions ?? this.config.maxSubmissionsPerCycle;

    // Fetch active competition markets if not supplied by the parent daemon cycle
    let marketsList = opts.markets;
    if (!marketsList) {
      marketsList = await this.adapter.fetchCompetitionMarkets();
      for (const m of marketsList) {
        this.ledger.upsertMarket(m);
      }
    }
    const marketMap = new Map<string, CompetitionMarket>();
    for (const m of marketsList) {
      marketMap.set(m.address.toLowerCase(), m);
    }

    // Clone entryState map so per-item slot decrements remain accurate across the batch
    const entryStates = new Map<string, EntryState>();
    if (opts.entryStates) {
      for (const [k, v] of opts.entryStates) {
        entryStates.set(k.toLowerCase(), { ...v });
      }
    }

    const finalizeReject = (
      pendingPath: string,
      fileName: string,
      reasonCode: InboxRejectionCode,
      detail: string,
      extra: Partial<InboxReceipt> = {},
    ): void => {
      const baseReceipt: InboxReceipt = {
        status: "rejected",
        reasonCode,
        detail,
        processedAt: new Date(this.nowFn()).toISOString(),
        dryRun: this.config.dryRun,
        sourceFile: fileName,
        movedTo: null,
        ...extra,
      };
      const fin = atomicFinalizeInboxFile({
        inboxDir: dirs.root,
        pendingPath,
        fileName,
        receipt: baseReceipt,
        moveFiles,
      });
      report.processed += 1;
      report.rejected += 1;
      if (
        reasonCode === "DUPLICATE_SIMHASH" ||
        reasonCode === "DUPLICATE_CONTENT_HASH" ||
        reasonCode === "DUPLICATE_CANONICAL_URL" ||
        reasonCode === "DUPLICATE_FACT_HASH" ||
        reasonCode === "DUPLICATE_FACT_FINGERPRINT" ||
        reasonCode === "DUPLICATE_SEMANTIC" ||
        reasonCode === "OPPOSING_STANCE_BLOCKED"
      ) {
        report.dedupRejected += 1;
        this.telemetry?.emit("info", "evidence_dedup_blocked", {
          source: "inbox",
          fileName,
          marketAddress: extra.marketAddress ?? null,
          reasonCode,
          reason: detail,
        });
      } else if (reasonCode === "KL_BELOW_THRESHOLD") {
        report.klRejected += 1;
      } else if (reasonCode === "QUALITY_BELOW_THRESHOLD") {
        report.qualityRejected += 1;
      }

      this.telemetry?.emit("info", "inbox_rejected", {
        fileName,
        reasonCode,
        marketAddress: extra.marketAddress ?? null,
        scout: extra.scout ?? null,
        detail,
      });

      report.items.push({
        fileName,
        status: "rejected",
        reasonCode,
        detail,
        movedPath: fin.movedPath,
        receiptPath: fin.receiptPath,
        receipt: fin.receipt,
      });
    };

    const finalizeAccept = (
      pendingPath: string,
      fileName: string,
      reasonCode: InboxAcceptedCode,
      detail: string,
      extra: Partial<InboxReceipt> = {},
    ): void => {
      const baseReceipt: InboxReceipt = {
        status: "accepted",
        reasonCode,
        detail,
        processedAt: new Date(this.nowFn()).toISOString(),
        dryRun: this.config.dryRun,
        sourceFile: fileName,
        movedTo: null,
        ...extra,
      };
      const fin = atomicFinalizeInboxFile({
        inboxDir: dirs.root,
        pendingPath,
        fileName,
        receipt: baseReceipt,
        moveFiles,
      });
      report.processed += 1;
      report.accepted += 1;
      this.telemetry?.emit("info", "inbox_accepted", {
        fileName,
        reasonCode,
        marketAddress: extra.marketAddress ?? null,
        scout: extra.scout ?? null,
        submissionId: extra.submissionId ?? null,
        klNats: extra.klNats ?? null,
        qualityScore: extra.qualityScore ?? null,
      });

      report.items.push({
        fileName,
        status: "accepted",
        reasonCode,
        detail,
        movedPath: fin.movedPath,
        receiptPath: fin.receiptPath,
        receipt: fin.receipt,
      });
    };

    // Scheduling hints do not bypass the gates below; stable sort keeps filename ties.
    const pendingCandidates = pendingFiles
      .map((fileName) => readPendingInboxCandidate(dirs.pending, fileName))
      .sort(compareInboxCandidates);
    for (let idx = 0; idx < pendingCandidates.length; idx += 1) {
      const item = pendingCandidates[idx]!;
      const { fileName } = item;
      const pendingPath = path.join(dirs.pending, fileName);

      if (opts.signal?.aborted) {
        report.deferred = pendingFiles.length - idx;
        break;
      }
      if (report.submissionsSucceeded >= maxSubmissions) {
        this.log(
          `[inbox] Reached submission budget (${maxSubmissions}); deferring ${pendingFiles.length - idx} pending file(s) to next cycle.`,
        );
        report.deferred = pendingFiles.length - idx;
        break;
      }
      if (this.adapter.getRateLimiter().isInLongCooldown()) {
        this.log(
          `[inbox] Rate limiter in long cooldown; deferring ${pendingFiles.length - idx} pending file(s).`,
        );
        report.deferred = pendingFiles.length - idx;
        break;
      }
      if (
        opts.limits &&
        (opts.limits.submitsLeftThisHour - report.submissionsSucceeded <= 0 ||
          opts.limits.dailyCapLeft - report.submissionsSucceeded <= 0)
      ) {
        this.log(
          `[inbox] Global quota exhausted; deferring ${pendingFiles.length - idx} pending file(s).`,
        );
        report.deferred = pendingFiles.length - idx;
        break;
      }
      if (!fs.existsSync(pendingPath)) {
        continue;
      }

      // 1-2. Report JSON and schema errors found while ranking the batch.
      if (!("candidate" in item)) {
        finalizeReject(pendingPath, fileName, item.reasonCode, item.detail);
        continue;
      }

      const { candidate } = item;
      const marketAddr = candidate.marketAddress.toLowerCase();
      const baseMeta: Partial<InboxReceipt> = {
        scout: candidate.scout,
        vertical: candidate.vertical,
        marketAddress: marketAddr,
        marketQuestion: candidate.marketQuestion,
        direction: candidate.proposedDirection,
        radarXUrl: candidate.radar?.xUrl ?? null,
      };

      // 3. Compliance check on scout-authored text fields
      const complianceSample = [
        candidate.whyHighKl,
        candidate.source.title,
        candidate.source.snippet ?? "",
        candidate.source.rawText ?? "",
      ].join("\n");
      const complianceHit = containsComplianceViolation(complianceSample);
      if (complianceHit) {
        finalizeReject(
          pendingPath,
          fileName,
          "COMPLIANCE_VIOLATION",
          complianceHit,
          baseMeta,
        );
        continue;
      }

      // 4. Primary URL policy check (reject X/Twitter/t.co/Reddit unless backed by verifiable primary URL)
      const urlResolution = resolvePrimarySourceUrl(candidate);
      if (!urlResolution.ok) {
        finalizeReject(
          pendingPath,
          fileName,
          urlResolution.reasonCode,
          urlResolution.detail,
          baseMeta,
        );
        continue;
      }
      baseMeta.radarXUrl = urlResolution.radarXUrl;

      // 4.5 Strict non-steering, factual-conciseness, and anti-prediction-market-odds gate
      const steeringCheck = checkCandidateNonSteeringAndConciseness({
        candidate,
        effectivePrimaryUrl: urlResolution.effectiveUrl,
        additionalUrls: urlResolution.additionalUrls,
      });
      if (!steeringCheck.ok) {
        finalizeReject(
          pendingPath,
          fileName,
          steeringCheck.reasonCode,
          steeringCheck.detail,
          baseMeta,
        );
        continue;
      }

      // 5. Market existence, open status, and 15-minute cutoff buffer
      const market = marketMap.get(marketAddr);
      if (!market) {
        finalizeReject(
          pendingPath,
          fileName,
          "MARKET_NOT_FOUND",
          `Market ${marketAddr} is not present in the active competition feed.`,
          baseMeta,
        );
        continue;
      }
      baseMeta.marketQuestion = market.question;

      if (market.status !== "open") {
        finalizeReject(
          pendingPath,
          fileName,
          "MARKET_NOT_OPEN",
          `Market ${marketAddr} has status=${market.status} (must be open).`,
          baseMeta,
        );
        continue;
      }

      const cutoffMs = Date.parse(market.evidenceCutoffAt);
      const nowMs = this.nowFn();
      if (!Number.isFinite(cutoffMs) || cutoffMs <= nowMs + INBOX_CUTOFF_BUFFER_MS) {
        finalizeReject(
          pendingPath,
          fileName,
          "MARKET_CUTOFF_TOO_CLOSE",
          `Market ${marketAddr} evidenceCutoffAt (${market.evidenceCutoffAt}) is inside the 15-minute cutoff buffer.`,
          baseMeta,
        );
        continue;
      }

      // 6. Enforce 3-slot/market cap (combining live entry-state and local SQLite ledger)
      let entryState = entryStates.get(marketAddr) ?? null;
      if (!entryState) {
        try {
          entryState = await this.adapter.getEntryState(market.address);
          entryStates.set(marketAddr, { ...entryState });
        } catch (err) {
          this.log(
            `[inbox] Entry-state probe failed for ${marketAddr}; falling back to local SQLite cap: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      const localSubCount = this.ledger.countSlotConsumingSubmissions({
        marketAddress: marketAddr,
        includeDryRun: this.config.dryRun,
      });
      const localRemaining = Math.max(0, INBOX_MAX_SLOTS_PER_MARKET - localSubCount);
      const effectiveRemaining = entryState
        ? Math.min(entryState.remainingOnMarket, localRemaining)
        : localRemaining;

      if (entryState && !entryState.canSubmit && effectiveRemaining > 0) {
        report.deferred += 1;
        this.log(
          `[inbox] Hourly submission limit exhausted for ${fileName} (remainingOnMarket=${entryState.remainingOnMarket}); deferred in inbox/pending for next hour.`,
        );
        continue;
      }

      if (effectiveRemaining <= 0) {
        finalizeReject(
          pendingPath,
          fileName,
          "MARKET_SLOT_CAP_REACHED",
          `Market ${marketAddr} reached the ${INBOX_MAX_SLOTS_PER_MARKET}-submission per-market cap (localCount=${localSubCount}, remainingOnMarket=${entryState?.remainingOnMarket ?? localRemaining}).`,
          baseMeta,
        );
        continue;
      }

      // 7. Fast-fail opposing stance lock before running network verification
      const activeStance = this.ledger.getActiveStanceForMarket(
        marketAddr,
        this.config.dryRun,
      );
      if (
        this.config.blockOpposingStance &&
        activeStance &&
        activeStance !== "NEUTRAL" &&
        candidate.proposedDirection !== activeStance
      ) {
        finalizeReject(
          pendingPath,
          fileName,
          "OPPOSING_STANCE_BLOCKED",
          `Blocked opposing-side scout candidate (${candidate.proposedDirection}) on market ${marketAddr} with locked stance ${activeStance}.`,
          baseMeta,
        );
        continue;
      }

      // 8. Run live verify-url (`verifyAndFetchSource`) on the effective primary URL.
      // Zero-hallucination rule: NEVER inject scout-supplied rawText or inflate authorityScore!
      const keywords = extractQuestionKeywords(market);
      let isDeclaredDataSource = false;
      try {
        const effCanon = canonicalizeUrl(urlResolution.effectiveUrl);
        isDeclaredDataSource = market.dataSources.some((ds) => {
          try {
            return canonicalizeUrl(ds) === effCanon;
          } catch {
            return false;
          }
        });
      } catch {
        // handled by verifyAndFetchSource
      }

      const rawPrimary: RawHarvestedSource = {
        url: urlResolution.effectiveUrl,
        title: candidate.source.title,
        sourceCategory: candidate.source.sourceCategory,
        publishedAt: candidate.source.publishedAt ?? null,
        snippet: candidate.source.snippet,
        structuredMetrics: candidate.source.structuredMetrics,
        authorityScore: isDeclaredDataSource ? 0.98 : undefined,
        requestMethod: candidate.source.requestMethod ?? "GET",
        requestBody: candidate.source.requestBody,
        requestHeaders: candidate.source.requestHeaders,
      };

      const verifiedPrimary = await verifyAndFetchSource({
        raw: rawPrimary,
        questionKeywords: keywords,
        userAgent: this.config.harvesterUserAgent,
        timeoutMs: this.config.harvesterTimeoutMs,
        httpClient: this.httpClient,
        fetchFn: this.fetchFn,
      });

      if (!verifiedPrimary) {
        finalizeReject(
          pendingPath,
          fileName,
          "URL_VERIFICATION_FAILED",
          `verify-url failed for primary source ${urlResolution.effectiveUrl} (non-2xx, empty, unsafe, or non-compliant).`,
          baseMeta,
        );
        continue;
      }

      // Post-redirect social & prediction-market URL guards
      if (isDisallowedSocialPrimaryUrl(verifiedPrimary.canonicalUrl)) {
        finalizeReject(
          pendingPath,
          fileName,
          "DISALLOWED_SOCIAL_PRIMARY_URL",
          `Primary source redirected to disallowed social host (${verifiedPrimary.canonicalUrl}).`,
          { ...baseMeta, canonicalUrl: verifiedPrimary.canonicalUrl },
        );
        continue;
      }
      if (
        isPredictionMarketUrl(verifiedPrimary.canonicalUrl) &&
        !/\b(polymarket|kalshi|metaculus|manifold|predictit)\b/i.test(market.question)
      ) {
        finalizeReject(
          pendingPath,
          fileName,
          "DISALLOWED_PREDICTION_MARKET_SOURCE",
          `Primary source redirected to another prediction market (${verifiedPrimary.canonicalUrl}), which earns $0 under Gensyn Delphi rules.`,
          { ...baseMeta, canonicalUrl: verifiedPrimary.canonicalUrl },
        );
        continue;
      }

      // Judge basic-fetchability gate (playbook section 3)
      const judgeUsable =
        verifiedPrimary.judgeFetchability.fetchable ||
        (verifiedPrimary.judgeFetchability.needsExcerptAndAttachment &&
          verifiedPrimary.attachmentCandidate !== null);
      if (!judgeUsable) {
        finalizeReject(
          pendingPath,
          fileName,
          "NOT_JUDGE_FETCHABLE",
          `Primary source ${verifiedPrimary.canonicalUrl} is not judge-fetchable and has no fallback excerpt attachment (${verifiedPrimary.judgeFetchability.blockedReason ?? "unfetchable"}).`,
          {
            ...baseMeta,
            canonicalUrl: verifiedPrimary.canonicalUrl,
            contentSha256: verifiedPrimary.contentSha256,
          },
        );
        continue;
      }

      // Zero-hallucination snippet promotion: include scout snippet ONLY if verbatim in fetched page
      if (
        candidate.source.snippet &&
        verifyQuoteAgainstSource(candidate.source.snippet, verifiedPrimary.normalizedText)
      ) {
        const cleanSnippet = candidate.source.snippet.replace(/\s+/g, " ").trim();
        if (
          !verifiedPrimary.verifiedQuotes.some(
            (q) => q.toLowerCase() === cleanSnippet.toLowerCase(),
          )
        ) {
          verifiedPrimary.verifiedQuotes = [
            cleanSnippet,
            ...verifiedPrimary.verifiedQuotes,
          ].slice(0, 2);
        }
      }

      const verifiedSources: VerifiedSource[] = [verifiedPrimary];
      report.sourcesVerified += 1;
      this.ledger.recordVerifiedSource(verifiedPrimary);

      // Verify optional additional primary URLs (up to 2 more -> max 3 total)
      for (const extraUrl of urlResolution.additionalUrls.slice(0, 2)) {
        const verifiedExtra = await verifyAndFetchSource({
          raw: {
            url: extraUrl,
            title: candidate.source.title,
            sourceCategory: candidate.source.sourceCategory,
            publishedAt: candidate.source.publishedAt ?? null,
          },
          questionKeywords: keywords,
          userAgent: this.config.harvesterUserAgent,
          timeoutMs: this.config.harvesterTimeoutMs,
          httpClient: this.httpClient,
          fetchFn: this.fetchFn,
        });
        if (
          verifiedExtra &&
          !isDisallowedSocialPrimaryUrl(verifiedExtra.canonicalUrl) &&
          !verifiedSources.some((s) => s.canonicalUrl === verifiedExtra.canonicalUrl)
        ) {
          verifiedSources.push(verifiedExtra);
          report.sourcesVerified += 1;
          this.ledger.recordVerifiedSource(verifiedExtra);
        }
      }

      baseMeta.canonicalUrl = verifiedPrimary.canonicalUrl;
      baseMeta.contentSha256 = verifiedPrimary.contentSha256;

      // 9. Calibrated LMSR KL evaluation & evidence composition (recomputed strictly from verified page)
      const seenHashes = this.ledger.listSeenEvidenceHashes({
        marketAddress: marketAddr,
        includeDryRun: this.config.dryRun,
      });

      const scoutCatalyst: ScoutCatalystEstimateHint | undefined = candidate.estimate
        ? {
            proposedDirection: candidate.proposedDirection,
            priorYes: candidate.estimate.priorYes,
            posteriorYes: candidate.estimate.posteriorYes,
            deltaP: candidate.estimate.deltaP,
            klNats: candidate.estimate.klNats,
            requiredKl: candidate.estimate.requiredKl,
            inSweetSpot: candidate.estimate.inSweetSpot,
            qualityFloorCleared: candidate.estimate.qualityFloorCleared,
            duplicate: candidate.estimate.duplicate,
            publishedAt:
              candidate.source.publishedAt ?? verifiedPrimary.publishedAt ?? null,
            nowMs: this.nowFn(),
          }
        : undefined;

      const rawComposed = await evaluateAndComposeEvidence({
        config: this.config,
        market,
        sources: verifiedSources,
        seenHashes,
        simhashThreshold: INBOX_SIMHASH_MAX_HAMMING,
        scoutCatalyst,
        fetchFn: this.fetchFn,
      });

      if (!rawComposed) {
        finalizeReject(
          pendingPath,
          fileName,
          "COMPOSITION_FAILED",
          `Could not compose a compliant evidence packet from ${verifiedPrimary.canonicalUrl}.`,
          baseMeta,
        );
        continue;
      }

      // Enforce <= 3 total items (note + links[] + files[]) and final non-steering/conciseness audit
      const composed = enforceSubmissionItemBudget(rawComposed);
      const outgoingSteeringHit = detectJudgeSteeringViolation(composed.note);
      if (outgoingSteeringHit) {
        finalizeReject(
          pendingPath,
          fileName,
          "JUDGE_STEERING_VIOLATION",
          `Outgoing note blocked by anti-steering guard: ${outgoingSteeringHit}`,
          baseMeta,
        );
        continue;
      }
      if (composed.note.length > MAX_OUTGOING_NOTE_CHARS) {
        finalizeReject(
          pendingPath,
          fileName,
          "FACTUAL_CONCISENESS_VIOLATION",
          `Outgoing note exceeds ${MAX_OUTGOING_NOTE_CHARS} character conciseness ceiling (${composed.note.length} chars).`,
          baseMeta,
        );
        continue;
      }

      const inSweetSpot =
        composed.evaluation.priorYes >= this.config.minYesOdds &&
        composed.evaluation.priorYes <= this.config.maxYesOdds;
      const requiredKl = inSweetSpot
        ? this.config.minExpectedKlNats
        : this.config.minExpectedKlNats * 2.5;
      const evalMeta: Partial<InboxReceipt> = {
        ...baseMeta,
        direction: composed.direction,
        links: composed.links,
        priorYes: composed.evaluation.priorYes,
        posteriorYes: composed.evaluation.posteriorYes,
        deltaP: composed.evaluation.deltaP,
        klNats: composed.evaluation.klDivergenceNats,
        requiredKl: Math.round(requiredKl * 10_000) / 10_000,
        inSweetSpot,
        qualityScore: composed.qualityScore?.totalScore,
        simhash64:
          composed.qualityScore?.simhash64 ?? computeSimHash64(composed.note),
        idempotencyKey: composed.idempotencyKey,
      };

      // 10. KL threshold gate (>=0.015 in-band / >=0.0375 out-of-band + |dP| >= minProbabilityShift)
      if (!composed.evaluation.meetsThreshold) {
        finalizeReject(
          pendingPath,
          fileName,
          "KL_BELOW_THRESHOLD",
          `KL=${composed.evaluation.klDivergenceNats.toFixed(4)} nats (required >= ${requiredKl.toFixed(4)} ${inSweetSpot ? "in-band" : "out-of-band"}), |dP|=${Math.abs(composed.evaluation.deltaP).toFixed(4)} (min ${this.config.minProbabilityShift}).`,
          evalMeta,
        );
        continue;
      }

      // 11. Direction agreement guard (prevents scout from accidentally locking opposing stance)
      if (composed.direction !== candidate.proposedDirection) {
        finalizeReject(
          pendingPath,
          fileName,
          "DIRECTION_MISMATCH",
          `Scout proposedDirection=${candidate.proposedDirection} disagrees with verified deterministic evaluation direction=${composed.direction}.`,
          evalMeta,
        );
        continue;
      }

      // 12. Multi-layer deduplication including SimHash64 (hamming <= 5) against SQLite seen_evidence_hashes
      const existingEvidence = this.ledger.getExistingEvidenceForMarket(
        marketAddr,
        this.config.dryRun,
      );
      const dedup = await checkEvidenceDeduplication({
        candidateNote: composed.note,
        candidateLinks: composed.links,
        candidateDirection: composed.direction,
        existingEvidence,
        activeMarketStance: activeStance,
        similarityThreshold: this.config.dedupSimilarityThreshold,
        blockOpposingStance: this.config.blockOpposingStance,
        seenHashes,
        candidateContentSha256: verifiedPrimary.contentSha256,
        candidateMetrics: verifiedPrimary.structuredMetrics,
        candidatePublishedAt: verifiedPrimary.publishedAt ?? null,
        simhashThreshold: INBOX_SIMHASH_MAX_HAMMING,
      });

      if (dedup.isOpposingStance) {
        finalizeReject(
          pendingPath,
          fileName,
          "OPPOSING_STANCE_BLOCKED",
          dedup.reason,
          evalMeta,
        );
        continue;
      }

      if (dedup.isDuplicate) {
        finalizeReject(
          pendingPath,
          fileName,
          mapDedupMethodToReasonCode(dedup.method, dedup.reason),
          dedup.reason,
          evalMeta,
        );
        continue;
      }

      // Belt-and-suspenders check on quality scorer's duplicate flag & floor
      if (composed.qualityScore) {
        if (composed.qualityScore.isDuplicateHash) {
          const reason =
            composed.qualityScore.duplicateReason ??
            "Blocked by seen-hashes novelty ledger.";
          finalizeReject(
            pendingPath,
            fileName,
            mapDedupMethodToReasonCode("seen_hash", reason),
            reason,
            evalMeta,
          );
          continue;
        }
        if (composed.qualityScore.totalScore < this.config.minEvidenceQualityScore) {
          finalizeReject(
            pendingPath,
            fileName,
            "QUALITY_BELOW_THRESHOLD",
            `Quality score ${composed.qualityScore.totalScore.toFixed(3)} below minimum ${this.config.minEvidenceQualityScore.toFixed(2)} (${composed.qualityScore.reasons.join("; ")}).`,
            evalMeta,
          );
          continue;
        }
      }

      // 13. Single-writer submission (dry-run or live POST /v1/submissions)
      report.submissionsAttempted += 1;
      try {
        const submitRes = await this.adapter.submitEvidence(composed);
        let finalSub = submitRes.data;

        if (
          !this.config.dryRun &&
          finalSub.status !== "rejected" &&
          finalSub.status !== "judged" &&
          finalSub.status !== "failed" &&
          finalSub.status !== "unmatched"
        ) {
          finalSub = await this.adapter.waitForSubmission(
            finalSub.id,
            composed.idempotencyKey,
            { timeoutMs: 240_000, signal: opts.signal },
          );
        }

        if (!this.config.dryRun && finalSub.status === "failed" && finalSub.canRetry) {
          const { payloadJson, attachmentsJson } = serializeComposedForDlq(composed);
          const retryAt =
            finalSub.retryAt ?? new Date(this.nowFn() + 60_000).toISOString();
          this.ledger.enqueueDeadLetter({
            idempotencyKey: composed.idempotencyKey,
            marketAddress: marketAddr,
            remoteSubmissionId: finalSub.id,
            payloadJson,
            attachmentsJson,
            errorCode: finalSub.code ?? "remote_failed_retryable",
            errorMessage: `Remote submission ${finalSub.id} failed with canRetry=true`,
            maxAttempts: this.config.maxDlqAttempts,
            nextRetryAt: retryAt,
          });
          report.dlqEnqueued += 1;
          report.submissionsFailed += 1;
          finalizeAccept(
            pendingPath,
            fileName,
            "ACCEPTED_DLQ_ENQUEUED",
            `Remote submission ${finalSub.id} failed retryably; queued in DLQ for replay at ${retryAt}.`,
            { ...evalMeta, submissionId: finalSub.id },
          );
          continue;
        }

        // Persist seen hashes to SQLite + seen-hashes.jsonl immediately so subsequent items dedup cleanly
        const qs = composed.qualityScore;
        this.ledger.recordSeenEvidenceHash({
          marketAddress: marketAddr,
          contentSha256: verifiedPrimary.contentSha256,
          canonicalUrlHash:
            qs?.canonicalUrlHash ?? computeCanonicalUrlHash(verifiedPrimary.canonicalUrl),
          factHash:
            qs?.factHash ??
            computeFactHash(
              composed.note,
              verifiedPrimary.structuredMetrics,
              verifiedPrimary.publishedAt,
            ),
          simhash64: qs?.simhash64 ?? computeSimHash64(composed.note),
          canonicalUrl: verifiedPrimary.canonicalUrl,
          direction: composed.direction,
          qualityScore: qs?.totalScore ?? 0.8,
          dryRun: this.config.dryRun,
        });

        // Update cached remaining slots in memory only when the submission actually consumed a slot
        if (entryState && consumesMarketSlot(finalSub, this.config.dryRun)) {
          entryState.remainingOnMarket = Math.max(0, entryState.remainingOnMarket - 1);
          if (entryState.remainingOnMarket <= 0) {
            entryState.canSubmit = false;
          }
        }

        report.submissionsSucceeded += 1;
        const acceptedCode: InboxAcceptedCode = this.config.dryRun
          ? "ACCEPTED_DRY_RUN"
          : "ACCEPTED_SUBMITTED";
        const detail = this.config.dryRun
          ? `DRY-RUN inbox evidence composed (${composed.direction}, KL=${composed.evaluation.klDivergenceNats.toFixed(4)}, Q=${(qs?.totalScore ?? 0).toFixed(3)}, url=${verifiedPrimary.canonicalUrl})`
          : `Submitted inbox evidence ${finalSub.id} -> status=${finalSub.status} verdict=${finalSub.markets[0]?.verdict ?? "n/a"}`;

        finalizeAccept(pendingPath, fileName, acceptedCode, detail, {
          ...evalMeta,
          submissionId: finalSub.id,
        });
      } catch (err) {
        report.submissionsFailed += 1;
        const cls = classifySubmissionError(err);
        if (!this.config.dryRun && cls.retryable) {
          const { payloadJson, attachmentsJson } = serializeComposedForDlq(composed);
          const backoffMs =
            cls.retryAfterMs ??
            computeJitteredBackoffMs({
              attempt: 1,
              baseDelayMs: 30_000,
              maxDelayMs: this.config.maxBackoffMs,
            });
          const nextRetryAt = new Date(this.nowFn() + backoffMs).toISOString();
          this.ledger.enqueueDeadLetter({
            idempotencyKey: composed.idempotencyKey,
            marketAddress: marketAddr,
            payloadJson,
            attachmentsJson,
            errorCode: cls.errorCode,
            errorMessage: cls.message,
            maxAttempts: this.config.maxDlqAttempts,
            nextRetryAt,
          });
          report.dlqEnqueued += 1;
          this.telemetry?.emit("warn", "dlq_enqueued", {
            source: "inbox",
            fileName,
            idempotencyKey: composed.idempotencyKey,
            marketAddress: marketAddr,
            errorCode: cls.errorCode,
            nextRetryAt,
          });
          finalizeAccept(
            pendingPath,
            fileName,
            "ACCEPTED_DLQ_ENQUEUED",
            `Transient submission failure (${cls.errorCode ?? "error"}): ${cls.message} -- queued in DLQ for ${nextRetryAt}.`,
            evalMeta,
          );
        } else {
          const rejCode: InboxRejectionCode =
            cls.errorCode === "cap_reached"
              ? "MARKET_SLOT_CAP_REACHED"
              : "SUBMISSION_FAILED";
          finalizeReject(
            pendingPath,
            fileName,
            rejCode,
            `Non-retryable submission failure (${cls.errorCode ?? "error"}): ${cls.message}`,
            evalMeta,
          );
        }
      }
    }

    report.finishedAt = new Date(this.nowFn()).toISOString();
    return report;
  }
}
