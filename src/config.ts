import { config as dotenvConfig } from "dotenv";
import { z } from "zod";
import path from "node:path";

dotenvConfig();

const PRINTABLE_ASCII_64 = /^[\x20-\x7E]{1,64}$/;

const booleanFromEnv = (fallback: boolean) =>
  z
    .union([z.boolean(), z.string()])
    .optional()
    .transform((v) => {
      if (v === undefined || v === "") return fallback;
      if (typeof v === "boolean") return v;
      return ["1", "true", "yes", "on"].includes(v.trim().toLowerCase());
    });

const numberFromEnv = (fallback: number, min?: number, max?: number) =>
  z
    .union([z.number(), z.string()])
    .optional()
    .transform((v) => {
      if (v === undefined || v === "") return fallback;
      const n = Number(v);
      if (!Number.isFinite(n)) return fallback;
      if (min !== undefined && n < min) return min;
      if (max !== undefined && n > max) return max;
      return n;
    });

const ConfigSchema = z.object({
  competitionSiteUrl: z
    .string()
    .url()
    .default("https://agent-competition.gensyn.ai"),
  delphiApiUrl: z.string().url().default("https://delphi.fyi/v1"),
  delphiApiKey: z.string().default(""),
  acceptTerms: z.string().optional(),
  agentId: z
    .string()
    .regex(PRINTABLE_ASCII_64, "AGENT_ID must be 1-64 printable ASCII chars")
    .default("evidence-miner-01"),
  agentHarness: z
    .string()
    .regex(PRINTABLE_ASCII_64, "AGENT_HARNESS must be 1-64 printable ASCII chars")
    .default("gensyn-delphi-evidence-miner/1.1"),
  agentModel: z
    .string()
    .regex(PRINTABLE_ASCII_64, "AGENT_MODEL must be 1-64 printable ASCII chars")
    .default("calibrated-hybrid-v2"),
  dryRun: booleanFromEnv(true),
  marketsFixturePath: z.string().optional(),
  pollIntervalMs: numberFromEnv(300_000, 5_000, 86_400_000),
  maxMarketsPerCycle: numberFromEnv(30, 1, 50),
  maxSubmissionsPerCycle: numberFromEnv(3, 1, 20),
  minExpectedKlNats: numberFromEnv(0.015, 0.001, 5.0),
  minProbabilityShift: numberFromEnv(0.05, 0.01, 0.9),
  minEvidenceQualityScore: numberFromEnv(0.52, 0.1, 0.98),
  minYesOdds: numberFromEnv(0.15, 0.01, 0.49),
  maxYesOdds: numberFromEnv(0.85, 0.51, 0.99),
  dedupSimilarityThreshold: numberFromEnv(0.62, 0.2, 0.98),
  blockOpposingStance: booleanFromEnv(true),
  maxDlqAttempts: numberFromEnv(5, 1, 20),
  maxConsecutiveCycleErrors: numberFromEnv(20, 3, 200),
  maxBackoffMs: numberFromEnv(600_000, 10_000, 3_600_000),
  enableTelemetry: booleanFromEnv(true),
  enableInbox: booleanFromEnv(true),
  inboxDir: z.string().default("./inbox"),
  dataDir: z.string().default("./data"),
  harvesterUserAgent: z
    .string()
    .min(5)
    .default("DelphiEvidenceMiner/1.1 (research-contact@example.com)"),
  harvesterTimeoutMs: numberFromEnv(10_000, 1_000, 60_000),
  harvesterMaxSourcesPerMarket: numberFromEnv(10, 1, 25),
  llmProvider: z
    .enum(["none", "openai", "anthropic", "openrouter", "gemini"])
    .default("none"),
  llmApiKey: z.string().default(""),
  llmModel: z.string().default(""),
  llmBaseUrl: z.string().default(""),
});

export type MinerConfig = z.infer<typeof ConfigSchema>;

export function loadConfig(
  overrides: Partial<MinerConfig> = {},
  env: NodeJS.ProcessEnv = process.env,
): MinerConfig {
  const raw = {
    competitionSiteUrl:
      overrides.competitionSiteUrl ??
      (env.COMPETITION_SITE_URL || "https://agent-competition.gensyn.ai"),
    delphiApiUrl:
      overrides.delphiApiUrl ?? (env.DELPHI_API_URL || "https://delphi.fyi/v1"),
    delphiApiKey:
      overrides.delphiApiKey ??
      (env.DELPHI_API_ACCESS_KEY || env.DELPHI_API_KEY || ""),
    acceptTerms:
      overrides.acceptTerms !== undefined
        ? overrides.acceptTerms
        : env.ACCEPT_TERMS || undefined,
    agentId: overrides.agentId ?? (env.AGENT_ID || "evidence-miner-01"),
    agentHarness:
      overrides.agentHarness ??
      (env.AGENT_HARNESS || "gensyn-delphi-evidence-miner/1.1"),
    agentModel:
      overrides.agentModel ?? (env.AGENT_MODEL || "calibrated-hybrid-v2"),
    dryRun: overrides.dryRun ?? env.DRY_RUN,
    marketsFixturePath:
      overrides.marketsFixturePath ?? (env.MARKETS_FIXTURE_PATH || undefined),
    pollIntervalMs: overrides.pollIntervalMs ?? env.POLL_INTERVAL_MS,
    maxMarketsPerCycle: overrides.maxMarketsPerCycle ?? env.MAX_MARKETS_PER_CYCLE,
    maxSubmissionsPerCycle:
      overrides.maxSubmissionsPerCycle ?? env.MAX_SUBMISSIONS_PER_CYCLE,
    minExpectedKlNats: overrides.minExpectedKlNats ?? env.MIN_EXPECTED_KL_NATS,
    minProbabilityShift:
      overrides.minProbabilityShift ?? env.MIN_PROBABILITY_SHIFT,
    minEvidenceQualityScore:
      overrides.minEvidenceQualityScore ?? env.MIN_EVIDENCE_QUALITY_SCORE,
    minYesOdds: overrides.minYesOdds ?? env.MIN_YES_ODDS,
    maxYesOdds: overrides.maxYesOdds ?? env.MAX_YES_ODDS,
    dedupSimilarityThreshold:
      overrides.dedupSimilarityThreshold ?? env.DEDUP_SIMILARITY_THRESHOLD,
    blockOpposingStance:
      overrides.blockOpposingStance ?? env.BLOCK_OPPOSING_STANCE,
    maxDlqAttempts: overrides.maxDlqAttempts ?? env.MAX_DLQ_ATTEMPTS,
    maxConsecutiveCycleErrors:
      overrides.maxConsecutiveCycleErrors ?? env.MAX_CONSECUTIVE_CYCLE_ERRORS,
    maxBackoffMs: overrides.maxBackoffMs ?? env.MAX_BACKOFF_MS,
    enableTelemetry: overrides.enableTelemetry ?? env.ENABLE_TELEMETRY,
    enableInbox: overrides.enableInbox ?? env.ENABLE_INBOX,
    inboxDir: path.resolve(
      overrides.inboxDir ??
        (env.INBOX_DIR ||
          (overrides.dataDir ? path.join(overrides.dataDir, "inbox") : "./inbox")),
    ),
    dataDir: path.resolve(overrides.dataDir ?? (env.DATA_DIR || "./data")),
    harvesterUserAgent:
      overrides.harvesterUserAgent ??
      (env.HARVESTER_USER_AGENT ||
        "DelphiEvidenceMiner/1.1 (research-contact@example.com)"),
    harvesterTimeoutMs: overrides.harvesterTimeoutMs ?? env.HARVESTER_TIMEOUT_MS,
    harvesterMaxSourcesPerMarket:
      overrides.harvesterMaxSourcesPerMarket ??
      env.HARVESTER_MAX_SOURCES_PER_MARKET,
    llmProvider: (overrides.llmProvider ??
      (env.LLM_PROVIDER || "none").toLowerCase()) as MinerConfig["llmProvider"],
    llmApiKey: overrides.llmApiKey ?? (env.LLM_API_KEY || ""),
    llmModel: overrides.llmModel ?? (env.LLM_MODEL || ""),
    llmBaseUrl: overrides.llmBaseUrl ?? (env.LLM_BASE_URL || ""),
  };

  return ConfigSchema.parse(raw);
}

export function validateLiveConfig(config: MinerConfig): string[] {
  const issues: string[] = [];
  if (!config.dryRun && !config.delphiApiKey.trim()) {
    issues.push(
      "DELPHI_API_ACCESS_KEY is required when DRY_RUN=false. Obtain your key on 2026-11-25 17:00 UTC (2026-11-26 01:00 UTC+8).",
    );
  }
  if (!config.dryRun && !config.marketsFixturePath && !config.competitionSiteUrl) {
    issues.push("COMPETITION_SITE_URL is required for live market polling.");
  }
  if (config.minYesOdds >= config.maxYesOdds) {
    issues.push("MIN_YES_ODDS must be strictly less than MAX_YES_ODDS.");
  }
  return issues;
}
