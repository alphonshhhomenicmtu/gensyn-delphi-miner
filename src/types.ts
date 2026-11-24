import type {
  EntryState,
  EvidenceLimits,
  Submission,
  SubmissionStatus,
} from "@gensyn-ai/gensyn-delphi-sdk";

export type EvidenceDirection = "YES" | "NO" | "NEUTRAL";

export type SourceCategory =
  | "market_data_source"
  | "official_filing"
  | "central_bank_macro"
  | "treasury_fiscal"
  | "academic_paper"
  | "onchain_protocol"
  | "exchange_market"
  | "prediction_market"
  | "code_release"
  | "primary_news"
  | "public_api";

export interface RawMarketCard {
  address: string;
  question: string;
  status: string;
  odds: { yes: number; no: number };
  evidenceCutoffAt: string;
  dataSources?: string[];
  forecasterProbability?: number | { yes: number; no?: number };
  closeAt?: string;
  closesAt?: string;
  resolvesAt?: string;
  createdAt?: string;
  category?: string;
  description?: string;
  resolutionCriteria?: string;
  rewardPotUsdc?: number;
  judgementPotRemainingBaseUnits?: string;
  submissionCount?: number;
  [key: string]: unknown;
}

export interface CompetitionMarket {
  address: string;
  question: string;
  status: string;
  yesProbability: number;
  noProbability: number;
  forecasterYesProbability: number | null;
  evidenceCutoffAt: string;
  closeAt: string | null;
  createdAt: string | null;
  category: string;
  description: string | null;
  resolutionCriteria: string | null;
  dataSources: string[];
  judgementPotRemainingUsdc: number | null;
  submissionCount: number | null;
  raw: RawMarketCard;
}

export interface PriorityScoreBreakdown {
  lmsrSensitivity: number;
  entropyScore: number;
  potScore: number;
  freshnessScore: number;
  urgencyScore: number;
  coverageScore: number;
  eligibilityBoost: number;
  total: number;
}

export interface RankedMarket {
  market: CompetitionMarket;
  entryState: EntryState | null;
  remainingSlots: number;
  existingSubmissionsCount: number;
  activeStance: EvidenceDirection | null;
  inSweetSpotBand: boolean;
  score: PriorityScoreBreakdown;
}

export interface ExtractedMetric {
  label: string;
  value: string;
  numericValue?: number;
  previousValue?: number;
  delta?: number;
  deltaPercent?: number;
  unit?: string;
  date?: string;
  observedAtUtc?: string;
}

export interface RawHarvestedSource {
  url: string;
  title: string;
  sourceCategory: SourceCategory;
  publishedAt: string | null;
  rawText?: string;
  snippet?: string;
  structuredMetrics?: ExtractedMetric[];
  authorityScore?: number;
  requestMethod?: "GET" | "POST";
  requestBody?: string;
  requestHeaders?: Record<string, string>;
}

export interface JudgeFetchabilityReport {
  fetchable: boolean;
  httpStatus: number | null;
  contentType: string | null;
  visibleTextLength: number;
  isPdf: boolean;
  blockedReason: string | null;
  needsExcerptAndAttachment: boolean;
}

export interface EvidenceQualityScore {
  freshnessScore: number;
  authorityScore: number;
  numericSpecificityScore: number;
  verifiabilityScore: number;
  noveltyScore: number;
  totalScore: number;
  isDuplicateHash: boolean;
  duplicateReason: string | null;
  simhash64: string;
  factHash: string;
  canonicalUrlHash: string;
  reasons: string[];
}

export interface VerifiedSource {
  originalUrl: string;
  canonicalUrl: string;
  title: string;
  sourceCategory: SourceCategory;
  publishedAt: string | null;
  fetchedAt: string;
  httpStatus: number;
  contentType: string;
  contentSha256: string;
  normalizedText: string;
  verifiedQuotes: string[];
  structuredMetrics: ExtractedMetric[];
  authorityScore: number;
  relevanceScore: number;
  judgeFetchability: JudgeFetchabilityReport;
  qualityScore?: EvidenceQualityScore;
  attachmentCandidate: {
    filename: string;
    contentType: string;
    data: Uint8Array;
  } | null;
}

export interface SeenEvidenceHashRecord {
  id: string;
  marketAddress: string;
  contentSha256: string;
  canonicalUrlHash: string;
  factHash: string;
  simhash64: string;
  canonicalUrl: string;
  direction: EvidenceDirection;
  qualityScore: number;
  dryRun: boolean;
  recordedAt: string;
}

export interface DeadLetterRecord {
  id: string;
  idempotencyKey: string;
  marketAddress: string;
  remoteSubmissionId: string | null;
  payloadJson: string;
  attachmentsJson: string;
  errorCode: string | null;
  errorMessage: string;
  attemptCount: number;
  maxAttempts: number;
  nextRetryAt: string;
  status: "pending" | "retrying" | "succeeded" | "exhausted" | "dead";
  createdAt: string;
  updatedAt: string;
}

export interface DeadLetterStats {
  pending: number;
  retrying: number;
  succeeded: number;
  exhausted: number;
  dead: number;
  total: number;
}

export interface DaemonHeartbeat {
  pid: number;
  agentId: string;
  dryRun: boolean;
  startedAt: string;
  lastHeartbeatAt: string;
  uptimeSeconds: number;
  state: "starting" | "running" | "sleeping" | "backoff" | "stopped" | "error";
  cycleCount: number;
  consecutiveCycleErrors: number;
  lastError: string | null;
  lastCycleSummary: {
    startedAt: string;
    finishedAt: string;
    durationMs: number;
    marketsFetched: number;
    marketsEvaluated: number;
    sourcesVerified: number;
    submissionsSucceeded: number;
    submissionsFailed: number;
    dlqReplayed: number;
  } | null;
  dlqPending: number;
  rateLimiter: {
    cooldownUntilMs: number;
    cooldownReason: string | null;
    consecutiveFailures: number;
  };
}

export interface FactFingerprint {
  canonicalUrls: string[];
  entities: string[];
  numbers: string[];
  dates: string[];
  tokens: string[];
  trigrams: string[];
}

export interface ExistingMarketEvidence {
  submissionId: string;
  marketAddress: string;
  direction: EvidenceDirection;
  status: string;
  note: string;
  links: string[];
  createdAt: string;
}

export interface DedupDecision {
  isDuplicate: boolean;
  isOpposingStance: boolean;
  reason: string;
  maxSimilarity: number;
  method:
    | "canonical_url"
    | "seen_hash"
    | "simhash_near_duplicate"
    | "fact_fingerprint"
    | "semantic_similarity"
    | "opposing_stance"
    | "llm_equivalence"
    | "none";
  matchedSubmissionId?: string;
  matchedUrl?: string;
}

export interface BeliefEvaluation {
  priorYes: number;
  posteriorYes: number;
  deltaP: number;
  deltaLogOdds: number;
  klDivergenceNats: number;
  direction: EvidenceDirection;
  confidence: number;
  signalTier: "high" | "medium" | "low";
  rationale: string;
  analystMode: "deterministic" | "llm";
  meetsThreshold: boolean;
  skipReason?: string;
}

export interface ComposedAttachment {
  filename: string;
  contentType: string;
  data: Uint8Array;
}

export interface ComposedEvidence {
  marketAddress: string;
  marketQuestion: string;
  direction: EvidenceDirection;
  asOfDate: string;
  note: string;
  links: string[];
  verifiedQuotes: Array<{ quote: string; sourceUrl: string }>;
  attachments: ComposedAttachment[];
  evaluation: BeliefEvaluation;
  qualityScore?: EvidenceQualityScore;
  sources: VerifiedSource[];
  idempotencyKey: string;
}

export interface LedgerSubmissionRecord {
  localId: string;
  idempotencyKey: string;
  remoteSubmissionId: string | null;
  marketAddress: string;
  direction: EvidenceDirection;
  status: SubmissionStatus | "pending_send" | "dry_run";
  verdict: string | null;
  reason: string | null;
  note: string;
  links: string[];
  files: Array<{ name: string | null; contentType: string; sizeBytes: number }>;
  bountyAmountBaseUnits: string | null;
  bountyState: string | null;
  settlementUpToBaseUnits: string | null;
  zeroPayReason: string | null;
  priorYes: number | null;
  posteriorYes: number | null;
  klNats: number | null;
  requestId: string | null;
  warnings: string | null;
  dryRun: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface EligibilityProgress {
  judgedSubmissions: number;
  distinctJudgedMarkets: number;
  minJudgedRequired: number;
  minMarketsRequired: number;
  qualifiedForPrizes: boolean;
  remainingSubmissionsToQualify: number;
  remainingMarketsToQualify: number;
  totalSubmissions: number;
  totalHeldUsdc: number;
  totalPaidUsdc: number;
  totalSettlementPotentialUsdc: number;
}

export interface MiningCycleReport {
  startedAt: string;
  finishedAt: string;
  durationMs?: number;
  dryRun: boolean;
  marketsFetched: number;
  marketsEligible: number;
  marketsEvaluated: number;
  sourcesHarvested: number;
  sourcesVerified: number;
  candidatesSkippedDedup: number;
  candidatesSkippedLowSignal: number;
  candidatesSkippedLowQuality?: number;
  inboxProcessed?: number;
  inboxAccepted?: number;
  inboxRejected?: number;
  inboxDeferred?: number;
  dlqReplayed?: number;
  dlqEnqueued?: number;
  submissionsAttempted: number;
  submissionsSucceeded: number;
  submissionsFailed: number;
  limits: EvidenceLimits | null;
  eligibility: EligibilityProgress;
  actions: Array<{
    marketAddress: string;
    question: string;
    outcome:
      | "submitted"
      | "dry_run_composed"
      | "inbox_submitted"
      | "inbox_dry_run_composed"
      | "inbox_rejected"
      | "inbox_dlq_enqueued"
      | "skipped_entry_state"
      | "skipped_no_sources"
      | "skipped_dedup"
      | "skipped_opposing_stance"
      | "skipped_low_signal"
      | "skipped_low_quality"
      | "skipped_terms"
      | "dlq_enqueued"
      | "error";
    detail: string;
    reasonCode?: string;
    inboxFile?: string;
    submissionId?: string;
    klNats?: number;
    deltaP?: number;
    qualityScore?: number;
    direction?: EvidenceDirection;
    links?: string[];
  }>;
}

export type RemoteSubmission = Submission;
