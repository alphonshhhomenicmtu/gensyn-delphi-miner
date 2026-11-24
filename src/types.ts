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
  | "academic_paper"
  | "onchain_protocol"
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
  unit?: string;
  date?: string;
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
  attachmentCandidate: {
    filename: string;
    contentType: string;
    data: Uint8Array;
  } | null;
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
  dryRun: boolean;
  marketsFetched: number;
  marketsEligible: number;
  marketsEvaluated: number;
  sourcesHarvested: number;
  sourcesVerified: number;
  candidatesSkippedDedup: number;
  candidatesSkippedLowSignal: number;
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
      | "skipped_entry_state"
      | "skipped_no_sources"
      | "skipped_dedup"
      | "skipped_opposing_stance"
      | "skipped_low_signal"
      | "skipped_terms"
      | "error";
    detail: string;
    submissionId?: string;
    klNats?: number;
    deltaP?: number;
    direction?: EvidenceDirection;
    links?: string[];
  }>;
}

export type RemoteSubmission = Submission;
