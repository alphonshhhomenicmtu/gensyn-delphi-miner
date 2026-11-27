import type { EntryState, EvidenceLimits } from "@gensyn-ai/gensyn-delphi-sdk";
import type { MinerConfig } from "../config.js";
import type {
  ComposedAttachment,
  ComposedEvidence,
  DaemonHeartbeat,
  DeadLetterRecord,
  EvidenceDirection,
  MiningCycleReport,
} from "../types.js";
import {
  classifySubmissionError,
  DelphiEvidenceAdapter,
} from "../client/delphi-adapter.js";
import { computeJitteredBackoffMs } from "../client/rate-limiter.js";
import { SubmissionLedger } from "../storage/ledger.js";
import { TelemetryLogger } from "../observability/telemetry.js";
import { rankMarkets } from "./ranker.js";
import { MultiSourceHarvester } from "./harvester.js";
import { evaluateAndComposeEvidence } from "./evaluator.js";
import { checkEvidenceDeduplication } from "./dedup.js";
import {
  computeCanonicalUrlHash,
  computeFactHash,
  computeSimHash64,
} from "./quality-scorer.js";
import {
  ScoutInboxAdapter,
  type InboxProcessReport,
} from "./inbox-adapter.js";

export interface MiningDaemonDeps {
  config: MinerConfig;
  adapter: DelphiEvidenceAdapter;
  ledger: SubmissionLedger;
  harvester: MultiSourceHarvester;
  inboxAdapter?: ScoutInboxAdapter;
  telemetry?: TelemetryLogger;
  log?: (...args: unknown[]) => void;
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

interface SerializedDlqAttachment {
  filename: string;
  contentType: string;
  dataBase64: string;
}

interface SerializedDlqPayload {
  marketAddress: string;
  marketQuestion: string;
  direction: EvidenceDirection;
  asOfDate: string;
  note: string;
  links: string[];
  evaluation: ComposedEvidence["evaluation"];
  qualityScore?: ComposedEvidence["qualityScore"];
  idempotencyKey: string;
}

export function inferDirectionFromNote(note: string | null): EvidenceDirection {
  if (!note) return "NEUTRAL";
  if (/implication\s*\(\s*YES\s*\)/i.test(note)) return "YES";
  if (/implication\s*\(\s*NO\s*\)/i.test(note)) return "NO";
  return "NEUTRAL";
}

function serializeComposedForDlq(composed: ComposedEvidence): {
  payloadJson: string;
  attachmentsJson: string;
} {
  const payload: SerializedDlqPayload = {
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
  const attachments: SerializedDlqAttachment[] = composed.attachments
    .slice(0, 3)
    .map((att) => ({
      filename: att.filename,
      contentType: att.contentType,
      dataBase64: Buffer.from(att.data).toString("base64"),
    }));
  return {
    payloadJson: JSON.stringify(payload),
    attachmentsJson: JSON.stringify(attachments),
  };
}

function deserializeDlqToComposed(record: DeadLetterRecord): ComposedEvidence {
  const payload = JSON.parse(record.payloadJson) as SerializedDlqPayload;
  const rawAttachments = JSON.parse(
    record.attachmentsJson || "[]",
  ) as SerializedDlqAttachment[];
  const attachments: ComposedAttachment[] = rawAttachments.map((att) => ({
    filename: att.filename,
    contentType: att.contentType,
    data: new Uint8Array(Buffer.from(att.dataBase64, "base64")),
  }));
  return {
    marketAddress: payload.marketAddress,
    marketQuestion: payload.marketQuestion,
    direction: payload.direction,
    asOfDate: payload.asOfDate,
    note: payload.note,
    links: payload.links,
    verifiedQuotes: [],
    attachments,
    evaluation: payload.evaluation,
    qualityScore: payload.qualityScore,
    sources: [],
    idempotencyKey: record.idempotencyKey,
  };
}

export class EvidenceMiningDaemon {
  private readonly config: MinerConfig;
  private readonly adapter: DelphiEvidenceAdapter;
  private readonly ledger: SubmissionLedger;
  private readonly harvester: MultiSourceHarvester;
  private readonly inboxAdapter: ScoutInboxAdapter;
  private readonly telemetry: TelemetryLogger;
  private readonly log: (...args: unknown[]) => void;
  private readonly fetchFn?: typeof fetch;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly startedAtMs = Date.now();
  private readonly startedAtIso = new Date().toISOString();

  private stopController = new AbortController();
  private cycleCount = 0;
  private consecutiveCycleErrors = 0;
  private lastError: string | null = null;
  private lastCycleSummary: DaemonHeartbeat["lastCycleSummary"] = null;

  constructor(deps: MiningDaemonDeps) {
    this.config = deps.config;
    this.adapter = deps.adapter;
    this.ledger = deps.ledger;
    this.harvester = deps.harvester;
    this.telemetry =
      deps.telemetry ??
      new TelemetryLogger(deps.config.dataDir, {
        enabled: deps.config.enableTelemetry,
      });
    this.log = deps.log ?? console.log;
    this.fetchFn = deps.fetchFn;
    this.sleepFn = deps.sleepFn ?? interruptibleSleep;
    this.inboxAdapter =
      deps.inboxAdapter ??
      new ScoutInboxAdapter({
        config: this.config,
        adapter: this.adapter,
        ledger: this.ledger,
        telemetry: this.telemetry,
        httpClient: this.harvester.getHttpClient(),
        fetchFn: this.fetchFn,
        log: this.log,
      });
  }

  getInboxAdapter(): ScoutInboxAdapter {
    return this.inboxAdapter;
  }

  /**
   * Standalone single-writer inbox ingestion pass: syncs remote history, checks Terms
   * & global limits, fetches active markets, and drains inbox/pending/*.json atomically.
   */
  async processInboxOnce(opts: {
    maxSubmissions?: number;
    moveFiles?: boolean;
  } = {}): Promise<InboxProcessReport> {
    await this.syncRemoteHistory();
    const termsCheck = await this.adapter.ensureTermsAccepted();
    if (!termsCheck.accepted) {
      throw new Error(termsCheck.message);
    }
    const limits = await this.adapter.getLimits();
    const markets = await this.adapter.fetchCompetitionMarkets();
    for (const m of markets) {
      this.ledger.upsertMarket(m);
    }
    const requestedMax = opts.maxSubmissions ?? this.config.maxSubmissionsPerCycle;
    const effectiveMax = Math.min(
      requestedMax,
      Math.max(0, limits.submitsLeftThisHour),
      Math.max(0, limits.dailyCapLeft),
    );
    return this.inboxAdapter.processPending({
      markets,
      maxSubmissions: effectiveMax,
      limits,
      moveFiles: opts.moveFiles ?? true,
      signal: this.stopController.signal,
    });
  }

  requestStop(): void {
    if (!this.stopController.signal.aborted) {
      this.stopController.abort();
    }
  }

  private isStopRequested(): boolean {
    return this.stopController.signal.aborted;
  }

  private emitHeartbeat(state: DaemonHeartbeat["state"]): void {
    const rl = this.adapter.getRateLimiter().getSnapshot();
    const dlq = this.ledger.getDeadLetterStats();
    const hb: DaemonHeartbeat = {
      pid: process.pid,
      agentId: this.config.agentId,
      dryRun: this.config.dryRun,
      startedAt: this.startedAtIso,
      lastHeartbeatAt: new Date().toISOString(),
      uptimeSeconds: Math.max(0, Math.floor((Date.now() - this.startedAtMs) / 1000)),
      state,
      cycleCount: this.cycleCount,
      consecutiveCycleErrors: this.consecutiveCycleErrors,
      lastError: this.lastError,
      lastCycleSummary: this.lastCycleSummary,
      dlqPending: dlq.pending,
      rateLimiter: {
        cooldownUntilMs: rl.cooldownUntilMs,
        cooldownReason: rl.cooldownReason,
        consecutiveFailures: rl.consecutiveFailures,
      },
    };
    this.telemetry.writeHeartbeat(hb);
  }

  async syncRemoteHistory(): Promise<number> {
    const remote = await this.adapter.listAllSubmissions();
    for (const sub of remote) {
      this.ledger.syncRemoteSubmission(sub, inferDirectionFromNote(sub.note));
    }
    this.ledger.reconcileTerminalDeadLetters();
    return remote.length;
  }

  /**
   * Replays due Dead-Letter Queue submissions using their persisted Idempotency-Key
   * (or POST /v1/submissions/:id/retry for retryable remote failures).
   */
  async drainDeadLetterQueue(maxItems = 3): Promise<{ replayed: number; failed: number }> {
    // Also cover terminal rows already in the ledger when remote sync is unavailable.
    this.ledger.reconcileTerminalDeadLetters();
    const due = this.ledger.listDueDeadLetters(new Date().toISOString(), maxItems);
    let replayed = 0;
    let failed = 0;

    for (const item of due) {
      if (this.isStopRequested()) break;
      if (this.adapter.getRateLimiter().isInLongCooldown()) break;

      this.ledger.markDeadLetterStatus(item.id, "retrying");
      try {
        let finalSub;
        if (item.remoteSubmissionId) {
          const retryRes = await this.adapter.retryFailedSubmission(
            item.remoteSubmissionId,
            item.idempotencyKey,
          );
          finalSub = retryRes.data;
        } else {
          const composed = deserializeDlqToComposed(item);
          const submitRes = await this.adapter.submitEvidence(composed);
          finalSub = submitRes.data;
        }

        if (
          !this.config.dryRun &&
          finalSub.status !== "rejected" &&
          finalSub.status !== "judged" &&
          finalSub.status !== "failed" &&
          finalSub.status !== "unmatched"
        ) {
          finalSub = await this.adapter.waitForSubmission(
            finalSub.id,
            item.idempotencyKey,
            { timeoutMs: 240_000, signal: this.stopController.signal },
          );
        }

        this.ledger.markDeadLetterStatus(item.id, "succeeded");
        replayed += 1;
        this.telemetry.emit("info", "dlq_replayed", {
          dlqId: item.id,
          idempotencyKey: item.idempotencyKey,
          marketAddress: item.marketAddress,
          submissionId: finalSub.id,
          status: finalSub.status,
        });
      } catch (err) {
        failed += 1;
        const cls = classifySubmissionError(err);
        if (!cls.retryable) {
          this.ledger.markDeadLetterStatus(item.id, "dead", {
            errorCode: cls.errorCode,
            errorMessage: cls.message,
          });
          this.telemetry.emit("warn", "dlq_exhausted", {
            dlqId: item.id,
            reason: "non_retryable",
            errorCode: cls.errorCode,
            message: cls.message,
          });
        } else {
          const backoffMs =
            cls.retryAfterMs ??
            computeJitteredBackoffMs({
              attempt: item.attemptCount + 1,
              baseDelayMs: 30_000,
              maxDelayMs: this.config.maxBackoffMs,
            });
          const nextRetryAt = new Date(Date.now() + backoffMs).toISOString();
          this.ledger.markDeadLetterStatus(item.id, "pending", {
            incrementAttempt: true,
            errorCode: cls.errorCode,
            errorMessage: cls.message,
            nextRetryAt,
          });
          const updated = this.ledger.getDeadLetterByIdempotencyKey(item.idempotencyKey);
          this.telemetry.emit(
            "warn",
            updated?.status === "exhausted" ? "dlq_exhausted" : "dlq_rescheduled",
            {
              dlqId: item.id,
              attemptCount: updated?.attemptCount ?? item.attemptCount + 1,
              nextRetryAt,
              errorCode: cls.errorCode,
              message: cls.message,
            },
          );
        }
      }
    }

    return { replayed, failed };
  }

  async runCycle(): Promise<MiningCycleReport> {
    const cycleStartMs = Date.now();
    const startedAt = new Date(cycleStartMs).toISOString();
    this.emitHeartbeat("running");
    this.telemetry.emit("info", "cycle_start", {
      dryRun: this.config.dryRun,
      cycleCount: this.cycleCount + 1,
    });

    const actions: MiningCycleReport["actions"] = [];
    let limits: EvidenceLimits | null = null;
    let sourcesHarvested = 0;
    let sourcesVerified = 0;
    let candidatesSkippedDedup = 0;
    let candidatesSkippedLowSignal = 0;
    let candidatesSkippedLowQuality = 0;
    let inboxProcessed = 0;
    let inboxAccepted = 0;
    let inboxRejected = 0;
    let inboxDeferred = 0;
    let dlqReplayed = 0;
    let dlqEnqueued = 0;
    let submissionsAttempted = 0;
    let submissionsSucceeded = 0;
    let submissionsFailed = 0;

    // 1. Sync remote account submissions so dedup & eligibility reflect full account history
    let syncedCount = 0;
    try {
      syncedCount = await this.syncRemoteHistory();
      if (syncedCount > 0) {
        this.log(`[sync] Synced ${syncedCount} remote submission(s) into local ledger.`);
      }
    } catch (syncErr) {
      const msg = syncErr instanceof Error ? syncErr.message : String(syncErr);
      this.log(`[sync] Non-fatal remote history sync warning (continuing cycle): ${msg}`);
    }

    // 2. Check Evidence Mining Terms before touching any submit route
    const termsCheck = await this.adapter.ensureTermsAccepted();
    this.log(`[terms] ${termsCheck.message}`);
    if (!termsCheck.accepted) {
      const report = this.finalizeCycleReport({
        cycleStartMs,
        startedAt,
        marketsFetched: 0,
        marketsEligible: 0,
        marketsEvaluated: 0,
        sourcesHarvested: 0,
        sourcesVerified: 0,
        candidatesSkippedDedup: 0,
        candidatesSkippedLowSignal: 0,
        candidatesSkippedLowQuality: 0,
        dlqReplayed: 0,
        dlqEnqueued: 0,
        submissionsAttempted: 0,
        submissionsSucceeded: 0,
        submissionsFailed: 0,
        limits: null,
        actions: [
          {
            marketAddress: "terms",
            question: "Evidence Mining Pilot Terms",
            outcome: "skipped_terms",
            detail: termsCheck.message,
          },
        ],
      });
      return report;
    }

    // 3. Check global account rate limits
    limits = await this.adapter.getLimits();
    this.log(
      `[limits] submitsLeftThisHour=${limits.submitsLeftThisHour} dailyCapLeft=${limits.dailyCapLeft}`,
    );
    if (limits.submitsLeftThisHour <= 0 || limits.dailyCapLeft <= 0) {
      this.log("[limits] Account quota exhausted for current window; skipping cycle.");
      return this.finalizeCycleReport({
        cycleStartMs,
        startedAt,
        marketsFetched: 0,
        marketsEligible: 0,
        marketsEvaluated: 0,
        sourcesHarvested: 0,
        sourcesVerified: 0,
        candidatesSkippedDedup: 0,
        candidatesSkippedLowSignal: 0,
        candidatesSkippedLowQuality: 0,
        dlqReplayed: 0,
        dlqEnqueued: 0,
        submissionsAttempted: 0,
        submissionsSucceeded: 0,
        submissionsFailed: 0,
        limits,
        actions,
      });
    }

    // 3.5 Drain due Dead-Letter Queue entries before mining fresh candidates
    if (!this.config.dryRun) {
      const dlqOutcome = await this.drainDeadLetterQueue(
        Math.min(3, limits.submitsLeftThisHour, limits.dailyCapLeft),
      );
      dlqReplayed = dlqOutcome.replayed;
      if (dlqReplayed > 0) {
        this.log(`[dlq] Replayed ${dlqReplayed} queued submission(s) successfully.`);
      }
    }

    // 4. Fetch competition markets feed (/markets.json or fixture)
    const markets = await this.adapter.fetchCompetitionMarkets();
    for (const m of markets) {
      this.ledger.upsertMarket(m);
    }

    const maxSubsThisCycle = Math.min(
      this.config.maxSubmissionsPerCycle,
      Math.max(0, limits.submitsLeftThisHour - dlqReplayed),
      Math.max(0, limits.dailyCapLeft - dlqReplayed),
    );

    // 4.5 Single-writer Grok-8x file-based inbox ingestion (inbox/pending/*.json).
    // Runs before built-in harvesting so breaking scout facts claim slots first while
    // updating SQLite seen-hashes, stance locks, and per-market slot counts atomically.
    if (this.config.enableInbox && !this.isStopRequested()) {
      const inboxReport = await this.inboxAdapter.processPending({
        markets,
        maxSubmissions: maxSubsThisCycle,
        limits: {
          ...limits,
          submitsLeftThisHour: Math.max(0, limits.submitsLeftThisHour - dlqReplayed),
          dailyCapLeft: Math.max(0, limits.dailyCapLeft - dlqReplayed),
        },
        signal: this.stopController.signal,
      });

      inboxProcessed = inboxReport.processed;
      inboxAccepted = inboxReport.accepted;
      inboxRejected = inboxReport.rejected;
      inboxDeferred = inboxReport.deferred;
      sourcesVerified += inboxReport.sourcesVerified;
      submissionsAttempted += inboxReport.submissionsAttempted;
      submissionsSucceeded += inboxReport.submissionsSucceeded;
      submissionsFailed += inboxReport.submissionsFailed;
      dlqEnqueued += inboxReport.dlqEnqueued;
      candidatesSkippedDedup += inboxReport.dedupRejected;
      candidatesSkippedLowSignal += inboxReport.klRejected;
      candidatesSkippedLowQuality += inboxReport.qualityRejected;

      if (inboxReport.pendingFound > 0) {
        this.log(
          `[inbox] Processed ${inboxReport.processed}/${inboxReport.pendingFound} file(s): accepted=${inboxReport.accepted}, rejected=${inboxReport.rejected}, deferred=${inboxReport.deferred}.`,
        );
      }

      for (const item of inboxReport.items) {
        const outcome: MiningCycleReport["actions"][number]["outcome"] =
          item.reasonCode === "ACCEPTED_SUBMITTED"
            ? "inbox_submitted"
            : item.reasonCode === "ACCEPTED_DRY_RUN"
              ? "inbox_dry_run_composed"
              : item.reasonCode === "ACCEPTED_DLQ_ENQUEUED"
                ? "inbox_dlq_enqueued"
                : "inbox_rejected";
        actions.push({
          marketAddress: item.receipt.marketAddress ?? "inbox",
          question: item.receipt.marketQuestion ?? item.fileName,
          outcome,
          detail: item.detail,
          reasonCode: item.reasonCode,
          inboxFile: item.fileName,
          submissionId: item.receipt.submissionId,
          klNats: item.receipt.klNats,
          deltaP: item.receipt.deltaP,
          qualityScore: item.receipt.qualityScore,
          direction: item.receipt.direction,
          links: item.receipt.links,
        });
      }
    }

    const eligibility = this.ledger.getEligibilityProgress(this.config.dryRun);
    const existingCountByMarket = new Map<string, number>();
    const activeStanceByMarket = new Map<string, EvidenceDirection | null>();
    const firstSeenByMarket = new Map<string, string | null>();

    for (const m of markets) {
      const addr = m.address.toLowerCase();
      existingCountByMarket.set(
        addr,
        this.ledger.countSlotConsumingSubmissions({
          marketAddress: addr,
          includeDryRun: this.config.dryRun,
        }),
      );
      activeStanceByMarket.set(
        addr,
        this.ledger.getActiveStanceForMarket(addr, this.config.dryRun),
      );
      firstSeenByMarket.set(addr, this.ledger.getMarketFirstSeenAt(addr));
    }

    // 5. Preliminary ranking to choose top candidates for entry-state lookup
    const prelimRanked = rankMarkets({
      markets,
      existingCountByMarket,
      activeStanceByMarket,
      firstSeenByMarket,
      eligibility,
      minYesOdds: this.config.minYesOdds,
      maxYesOdds: this.config.maxYesOdds,
    });

    const probeTargets = prelimRanked.slice(
      0,
      Math.min(prelimRanked.length, this.config.maxMarketsPerCycle * 2),
    );
    const entryStates = new Map<string, EntryState>();
    for (const item of probeTargets) {
      try {
        const state = await this.adapter.getEntryState(item.market.address);
        entryStates.set(item.market.address.toLowerCase(), state);
        const potUsdc = /^\d+$/.test(state.judgementPotRemainingBaseUnits)
          ? Number(BigInt(state.judgementPotRemainingBaseUnits)) / 1e6
          : null;
        this.ledger.upsertMarket(item.market, state.remainingOnMarket, potUsdc);
      } catch (err) {
        this.log(
          `[entry-state] Failed for ${item.market.address}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const finalRanked = rankMarkets({
      markets: probeTargets.map((p) => p.market),
      entryStates,
      existingCountByMarket,
      activeStanceByMarket,
      firstSeenByMarket,
      eligibility,
      minYesOdds: this.config.minYesOdds,
      maxYesOdds: this.config.maxYesOdds,
    });

    const selected = finalRanked.slice(0, this.config.maxMarketsPerCycle);
    this.log(
      `[ranker] Fetched ${markets.length} markets; ${finalRanked.length} eligible; evaluating top ${selected.length}.`,
    );

    let marketsEvaluated = 0;

    // Pre-harvest top selected markets concurrently (bounded read-only pool) for low-latency cycles
    // while keeping dedup, stance locks, rate limits, and submissions strictly sequential in rank order.
    const prefetchedHarvest = new Map<
      string,
      { rawCount: number; verified: Awaited<ReturnType<MultiSourceHarvester["harvestAndVerify"]>>["verified"] }
    >();
    if (
      submissionsSucceeded < maxSubsThisCycle &&
      !this.adapter.getRateLimiter().isInLongCooldown()
    ) {
      const harvestConcurrency = Math.min(4, Math.max(1, selected.length));
      let cursorIdx = 0;
      const workers = Array.from({ length: harvestConcurrency }, async () => {
        while (cursorIdx < selected.length && !this.isStopRequested()) {
          const idx = cursorIdx;
          cursorIdx += 1;
          const target = selected[idx]!;
          const addr = target.market.address;
          try {
            const seenHashes = this.ledger.listSeenEvidenceHashes({
              marketAddress: addr,
              includeDryRun: this.config.dryRun,
            });
            const res = await this.harvester.harvestAndVerify(target.market, {
              seenHashes,
            });
            prefetchedHarvest.set(addr, res);
          } catch {
            prefetchedHarvest.set(addr, { rawCount: 0, verified: [] });
          }
        }
      });
      await Promise.all(workers);
    }

    for (const target of selected) {
      if (this.isStopRequested()) break;
      if (submissionsSucceeded >= maxSubsThisCycle) {
        this.log(`[cycle] Reached per-cycle submission cap (${maxSubsThisCycle}).`);
        break;
      }
      if (this.adapter.getRateLimiter().isInLongCooldown()) {
        this.log("[cycle] Rate limiter entered long cooldown; pausing remaining targets.");
        break;
      }

      marketsEvaluated += 1;
      const m = target.market;
      this.log(
        `[mine] (${marketsEvaluated}/${selected.length}) score=${target.score.total.toFixed(3)} yes=${(m.yesProbability * 100).toFixed(1)}% slots=${target.remainingSlots} :: ${m.question}`,
      );

      let composed: ComposedEvidence | null = null;
      try {
        const perMarketRemote = await this.adapter.listAllSubmissions({
          market: m.address,
          maxPages: 3,
        });
        for (const s of perMarketRemote) {
          this.ledger.syncRemoteSubmission(s, inferDirectionFromNote(s.note));
        }

        const seenHashes = this.ledger.listSeenEvidenceHashes({
          marketAddress: m.address,
          includeDryRun: this.config.dryRun,
        });

        const harvestResult =
          prefetchedHarvest.get(m.address) ??
          (await this.harvester.harvestAndVerify(m, { seenHashes }));
        const { rawCount, verified } = harvestResult;
        sourcesHarvested += rawCount;
        sourcesVerified += verified.length;

        for (const src of verified) {
          this.ledger.recordVerifiedSource(src);
        }

        if (verified.length === 0) {
          actions.push({
            marketAddress: m.address,
            question: m.question,
            outcome: "skipped_no_sources",
            detail: `Harvested ${rawCount} raw candidates; 0 passed primary-source verification.`,
          });
          continue;
        }

        composed = await evaluateAndComposeEvidence({
          config: this.config,
          market: m,
          sources: verified,
          seenHashes,
          fetchFn: this.fetchFn,
        });

        if (!composed) {
          actions.push({
            marketAddress: m.address,
            question: m.question,
            outcome: "skipped_low_signal",
            detail: "Composer could not produce a compliant evidence packet.",
          });
          continue;
        }

        if (!composed.evaluation.meetsThreshold) {
          candidatesSkippedLowSignal += 1;
          actions.push({
            marketAddress: m.address,
            question: m.question,
            outcome: "skipped_low_signal",
            detail:
              composed.evaluation.skipReason ??
              `KL=${composed.evaluation.klDivergenceNats} below threshold.`,
            klNats: composed.evaluation.klDivergenceNats,
            deltaP: composed.evaluation.deltaP,
            qualityScore: composed.qualityScore?.totalScore,
            direction: composed.direction,
          });
          continue;
        }

        // Evidence Quality & Novelty gate (prevents weak or duplicate submissions)
        if (composed.qualityScore) {
          this.telemetry.emit("info", "evidence_scored", {
            marketAddress: m.address,
            totalScore: composed.qualityScore.totalScore,
            freshnessScore: composed.qualityScore.freshnessScore,
            authorityScore: composed.qualityScore.authorityScore,
            numericSpecificityScore: composed.qualityScore.numericSpecificityScore,
            noveltyScore: composed.qualityScore.noveltyScore,
            isDuplicateHash: composed.qualityScore.isDuplicateHash,
          });

          if (composed.qualityScore.isDuplicateHash) {
            candidatesSkippedDedup += 1;
            this.telemetry.emit("info", "evidence_dedup_blocked", {
              marketAddress: m.address,
              method: "seen_hash",
              reason: composed.qualityScore.duplicateReason,
            });
            actions.push({
              marketAddress: m.address,
              question: m.question,
              outcome: "skipped_dedup",
              detail:
                composed.qualityScore.duplicateReason ??
                "Blocked by seen-hashes novelty ledger.",
              qualityScore: composed.qualityScore.totalScore,
              direction: composed.direction,
            });
            continue;
          }

          if (composed.qualityScore.totalScore < this.config.minEvidenceQualityScore) {
            candidatesSkippedLowQuality += 1;
            actions.push({
              marketAddress: m.address,
              question: m.question,
              outcome: "skipped_low_quality",
              detail: `Quality score ${composed.qualityScore.totalScore.toFixed(3)} below minimum ${this.config.minEvidenceQualityScore.toFixed(2)} (${composed.qualityScore.reasons.join("; ")})`,
              qualityScore: composed.qualityScore.totalScore,
              direction: composed.direction,
            });
            continue;
          }
        }

        const existingEvidence = this.ledger.getExistingEvidenceForMarket(
          m.address,
          this.config.dryRun,
        );
        const activeStance = this.ledger.getActiveStanceForMarket(
          m.address,
          this.config.dryRun,
        );
        const primarySource = composed.sources[0];

        const dedup = await checkEvidenceDeduplication({
          candidateNote: composed.note,
          candidateLinks: composed.links,
          candidateDirection: composed.direction,
          existingEvidence,
          activeMarketStance: activeStance,
          similarityThreshold: this.config.dedupSimilarityThreshold,
          blockOpposingStance: this.config.blockOpposingStance,
          seenHashes,
          candidateContentSha256: primarySource?.contentSha256,
          candidateMetrics: primarySource?.structuredMetrics,
          candidatePublishedAt: primarySource?.publishedAt ?? null,
        });

        if (dedup.isOpposingStance) {
          candidatesSkippedDedup += 1;
          this.telemetry.emit("info", "evidence_dedup_blocked", {
            marketAddress: m.address,
            method: dedup.method,
            reason: dedup.reason,
          });
          actions.push({
            marketAddress: m.address,
            question: m.question,
            outcome: "skipped_opposing_stance",
            detail: dedup.reason,
            direction: composed.direction,
          });
          continue;
        }

        if (dedup.isDuplicate) {
          candidatesSkippedDedup += 1;
          this.telemetry.emit("info", "evidence_dedup_blocked", {
            marketAddress: m.address,
            method: dedup.method,
            reason: dedup.reason,
          });
          actions.push({
            marketAddress: m.address,
            question: m.question,
            outcome: "skipped_dedup",
            detail: dedup.reason,
            direction: composed.direction,
          });
          continue;
        }

        submissionsAttempted += 1;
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
            { timeoutMs: 240_000, signal: this.stopController.signal },
          );
        }

        // If remote server accepted POST but judging failed with canRetry=true, enqueue in DLQ
        if (!this.config.dryRun && finalSub.status === "failed" && finalSub.canRetry) {
          const { payloadJson, attachmentsJson } = serializeComposedForDlq(composed);
          const retryAt =
            finalSub.retryAt ?? new Date(Date.now() + 60_000).toISOString();
          this.ledger.enqueueDeadLetter({
            idempotencyKey: composed.idempotencyKey,
            marketAddress: m.address,
            remoteSubmissionId: finalSub.id,
            payloadJson,
            attachmentsJson,
            errorCode: finalSub.code ?? "remote_failed_retryable",
            errorMessage: `Remote submission ${finalSub.id} failed with canRetry=true`,
            maxAttempts: this.config.maxDlqAttempts,
            nextRetryAt: retryAt,
          });
          dlqEnqueued += 1;
          submissionsFailed += 1;
          actions.push({
            marketAddress: m.address,
            question: m.question,
            outcome: "dlq_enqueued",
            detail: `Remote submission ${finalSub.id} failed retryably; queued for DLQ retry at ${retryAt}.`,
            submissionId: finalSub.id,
            direction: composed.direction,
            links: composed.links,
          });
          continue;
        }

        // Persist seen hashes to SQLite + JSONL so exact/near-duplicates never re-submit
        if (primarySource) {
          const qs = composed.qualityScore;
          this.ledger.recordSeenEvidenceHash({
            marketAddress: m.address,
            contentSha256: primarySource.contentSha256,
            canonicalUrlHash:
              qs?.canonicalUrlHash ?? computeCanonicalUrlHash(primarySource.canonicalUrl),
            factHash:
              qs?.factHash ??
              computeFactHash(
                composed.note,
                primarySource.structuredMetrics,
                primarySource.publishedAt,
              ),
            simhash64: qs?.simhash64 ?? computeSimHash64(composed.note),
            canonicalUrl: primarySource.canonicalUrl,
            direction: composed.direction,
            qualityScore: qs?.totalScore ?? 0.8,
            dryRun: this.config.dryRun,
          });
        }

        submissionsSucceeded += 1;
        actions.push({
          marketAddress: m.address,
          question: m.question,
          outcome: this.config.dryRun ? "dry_run_composed" : "submitted",
          detail: this.config.dryRun
            ? `DRY-RUN composed (${composed.direction}, Q=${(composed.qualityScore?.totalScore ?? 0).toFixed(3)}, KL=${composed.evaluation.klDivergenceNats.toFixed(4)}, dP=${(composed.evaluation.deltaP * 100).toFixed(1)}pp, ${composed.verifiedQuotes.length} verified quote(s), ${composed.attachments.length} attachment(s))`
            : `Submitted ${finalSub.id} -> status=${finalSub.status} verdict=${finalSub.markets[0]?.verdict ?? "n/a"} bounty=${finalSub.markets[0]?.bounty?.amount ?? "0"}`,
          submissionId: finalSub.id,
          klNats: composed.evaluation.klDivergenceNats,
          deltaP: composed.evaluation.deltaP,
          qualityScore: composed.qualityScore?.totalScore,
          direction: composed.direction,
          links: composed.links,
        });
      } catch (err) {
        submissionsFailed += 1;
        const cls = classifySubmissionError(err);
        if (composed && !this.config.dryRun && cls.retryable) {
          const { payloadJson, attachmentsJson } = serializeComposedForDlq(composed);
          const backoffMs =
            cls.retryAfterMs ??
            computeJitteredBackoffMs({
              attempt: 1,
              baseDelayMs: 30_000,
              maxDelayMs: this.config.maxBackoffMs,
            });
          const nextRetryAt = new Date(Date.now() + backoffMs).toISOString();
          this.ledger.enqueueDeadLetter({
            idempotencyKey: composed.idempotencyKey,
            marketAddress: m.address,
            payloadJson,
            attachmentsJson,
            errorCode: cls.errorCode,
            errorMessage: cls.message,
            maxAttempts: this.config.maxDlqAttempts,
            nextRetryAt,
          });
          dlqEnqueued += 1;
          this.telemetry.emit("warn", "dlq_enqueued", {
            idempotencyKey: composed.idempotencyKey,
            marketAddress: m.address,
            errorCode: cls.errorCode,
            nextRetryAt,
          });
          actions.push({
            marketAddress: m.address,
            question: m.question,
            outcome: "dlq_enqueued",
            detail: `Transient submission failure (${cls.errorCode ?? "error"}): ${cls.message} — queued in DLQ for ${nextRetryAt}`,
            direction: composed.direction,
            links: composed.links,
          });
        } else {
          actions.push({
            marketAddress: m.address,
            question: m.question,
            outcome: "error",
            detail: cls.message,
          });
        }
      }
    }

    return this.finalizeCycleReport({
      cycleStartMs,
      startedAt,
      marketsFetched: markets.length,
      marketsEligible: finalRanked.length,
      marketsEvaluated,
      sourcesHarvested,
      sourcesVerified,
      candidatesSkippedDedup,
      candidatesSkippedLowSignal,
      candidatesSkippedLowQuality,
      inboxProcessed,
      inboxAccepted,
      inboxRejected,
      inboxDeferred,
      dlqReplayed,
      dlqEnqueued,
      submissionsAttempted,
      submissionsSucceeded,
      submissionsFailed,
      limits,
      actions,
    });
  }

  private finalizeCycleReport(params: {
    cycleStartMs: number;
    startedAt: string;
    marketsFetched: number;
    marketsEligible: number;
    marketsEvaluated: number;
    sourcesHarvested: number;
    sourcesVerified: number;
    candidatesSkippedDedup: number;
    candidatesSkippedLowSignal: number;
    candidatesSkippedLowQuality: number;
    inboxProcessed?: number;
    inboxAccepted?: number;
    inboxRejected?: number;
    inboxDeferred?: number;
    dlqReplayed: number;
    dlqEnqueued: number;
    submissionsAttempted: number;
    submissionsSucceeded: number;
    submissionsFailed: number;
    limits: EvidenceLimits | null;
    actions: MiningCycleReport["actions"];
  }): MiningCycleReport {
    const finishedAtMs = Date.now();
    const finishedAt = new Date(finishedAtMs).toISOString();
    const durationMs = finishedAtMs - params.cycleStartMs;
    this.cycleCount += 1;
    this.consecutiveCycleErrors = 0;
    this.lastError = null;
    this.lastCycleSummary = {
      startedAt: params.startedAt,
      finishedAt,
      durationMs,
      marketsFetched: params.marketsFetched,
      marketsEvaluated: params.marketsEvaluated,
      sourcesVerified: params.sourcesVerified,
      submissionsSucceeded: params.submissionsSucceeded,
      submissionsFailed: params.submissionsFailed,
      dlqReplayed: params.dlqReplayed,
    };

    const report: MiningCycleReport = {
      startedAt: params.startedAt,
      finishedAt,
      durationMs,
      dryRun: this.config.dryRun,
      marketsFetched: params.marketsFetched,
      marketsEligible: params.marketsEligible,
      marketsEvaluated: params.marketsEvaluated,
      sourcesHarvested: params.sourcesHarvested,
      sourcesVerified: params.sourcesVerified,
      candidatesSkippedDedup: params.candidatesSkippedDedup,
      candidatesSkippedLowSignal: params.candidatesSkippedLowSignal,
      candidatesSkippedLowQuality: params.candidatesSkippedLowQuality,
      inboxProcessed: params.inboxProcessed ?? 0,
      inboxAccepted: params.inboxAccepted ?? 0,
      inboxRejected: params.inboxRejected ?? 0,
      inboxDeferred: params.inboxDeferred ?? 0,
      dlqReplayed: params.dlqReplayed,
      dlqEnqueued: params.dlqEnqueued,
      submissionsAttempted: params.submissionsAttempted,
      submissionsSucceeded: params.submissionsSucceeded,
      submissionsFailed: params.submissionsFailed,
      limits: params.limits,
      eligibility: this.ledger.getEligibilityProgress(this.config.dryRun),
      actions: params.actions,
    };

    this.telemetry.emit("info", "cycle_complete", {
      durationMs,
      marketsFetched: report.marketsFetched,
      marketsEvaluated: report.marketsEvaluated,
      sourcesVerified: report.sourcesVerified,
      submissionsSucceeded: report.submissionsSucceeded,
      submissionsFailed: report.submissionsFailed,
      dlqReplayed: report.dlqReplayed,
      dlqEnqueued: report.dlqEnqueued,
    });
    this.emitHeartbeat("sleeping");
    return report;
  }

  /**
   * Bulletproof 24h unattended supervisor loop with adaptive error backoff,
   * automatic reconnect recovery, atomic heartbeat updates, and graceful shutdown.
   */
  async startLoop(): Promise<void> {
    this.emitHeartbeat("starting");
    this.log(
      `[daemon] Starting Delphi Evidence Miner (dryRun=${this.config.dryRun}, interval=${this.config.pollIntervalMs}ms, agentId=${this.config.agentId})`,
    );

    while (!this.isStopRequested()) {
      let sleepMs = this.config.pollIntervalMs;
      try {
        const report = await this.runCycle();
        this.log(
          `[daemon] Cycle #${this.cycleCount} finished in ${report.durationMs ?? 0}ms: evaluated=${report.marketsEvaluated}, verifiedSources=${report.sourcesVerified}, submitted=${report.submissionsSucceeded}, dlqReplayed=${report.dlqReplayed ?? 0}, eligibility=${report.eligibility.judgedSubmissions}/${report.eligibility.minJudgedRequired} judged across ${report.eligibility.distinctJudgedMarkets}/${report.eligibility.minMarketsRequired} markets.`,
        );
      } catch (err) {
        this.consecutiveCycleErrors += 1;
        this.lastError = err instanceof Error ? err.message : String(err);
        sleepMs = computeJitteredBackoffMs({
          attempt: this.consecutiveCycleErrors,
          baseDelayMs: 15_000,
          maxDelayMs: this.config.maxBackoffMs,
        });
        this.telemetry.emit("error", "cycle_error", {
          consecutiveCycleErrors: this.consecutiveCycleErrors,
          backoffMs: sleepMs,
          error: this.lastError,
        });
        this.emitHeartbeat("backoff");
        this.log(
          `[daemon] Cycle error (#${this.consecutiveCycleErrors}): ${this.lastError}. Auto-reconnecting in ${Math.round(sleepMs / 1000)}s...`,
        );

        if (this.consecutiveCycleErrors >= this.config.maxConsecutiveCycleErrors) {
          this.log(
            `[daemon] Reached maxConsecutiveCycleErrors (${this.config.maxConsecutiveCycleErrors}); cooling down at max backoff (${Math.round(this.config.maxBackoffMs / 1000)}s) and continuing auto-reconnect.`,
          );
          sleepMs = this.config.maxBackoffMs;
        }
      }

      if (this.isStopRequested()) break;
      try {
        await this.sleepFn(sleepMs, this.stopController.signal);
      } catch {
        break;
      }
    }

    this.emitHeartbeat("stopped");
    this.telemetry.emit("info", "daemon_stopped", {
      cycleCount: this.cycleCount,
    });
    this.log("[daemon] Stopped gracefully.");
  }
}

async function interruptibleSleep(
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return;
  await new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
