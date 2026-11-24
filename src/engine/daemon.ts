import type { EntryState, EvidenceLimits } from "@gensyn-ai/gensyn-delphi-sdk";
import type { MinerConfig } from "../config.js";
import type {
  EvidenceDirection,
  MiningCycleReport,
} from "../types.js";
import { DelphiEvidenceAdapter } from "../client/delphi-adapter.js";
import { SubmissionLedger } from "../storage/ledger.js";
import { rankMarkets } from "./ranker.js";
import { MultiSourceHarvester } from "./harvester.js";
import { evaluateAndComposeEvidence } from "./evaluator.js";
import { checkEvidenceDeduplication } from "./dedup.js";

export interface MiningDaemonDeps {
  config: MinerConfig;
  adapter: DelphiEvidenceAdapter;
  ledger: SubmissionLedger;
  harvester: MultiSourceHarvester;
  log?: (...args: unknown[]) => void;
  fetchFn?: typeof fetch;
}

export function inferDirectionFromNote(note: string | null): EvidenceDirection {
  if (!note) return "NEUTRAL";
  if (/implication\s*\(\s*YES\s*\)/i.test(note)) return "YES";
  if (/implication\s*\(\s*NO\s*\)/i.test(note)) return "NO";
  return "NEUTRAL";
}

export class EvidenceMiningDaemon {
  private readonly config: MinerConfig;
  private readonly adapter: DelphiEvidenceAdapter;
  private readonly ledger: SubmissionLedger;
  private readonly harvester: MultiSourceHarvester;
  private readonly log: (...args: unknown[]) => void;
  private readonly fetchFn?: typeof fetch;
  private stopRequested = false;

  constructor(deps: MiningDaemonDeps) {
    this.config = deps.config;
    this.adapter = deps.adapter;
    this.ledger = deps.ledger;
    this.harvester = deps.harvester;
    this.log = deps.log ?? console.log;
    this.fetchFn = deps.fetchFn;
  }

  requestStop(): void {
    this.stopRequested = true;
  }

  async syncRemoteHistory(): Promise<number> {
    const remote = await this.adapter.listAllSubmissions();
    for (const sub of remote) {
      this.ledger.syncRemoteSubmission(sub, inferDirectionFromNote(sub.note));
    }
    return remote.length;
  }

  async runCycle(): Promise<MiningCycleReport> {
    const startedAt = new Date().toISOString();
    const actions: MiningCycleReport["actions"] = [];
    let limits: EvidenceLimits | null = null;
    let sourcesHarvested = 0;
    let sourcesVerified = 0;
    let candidatesSkippedDedup = 0;
    let candidatesSkippedLowSignal = 0;
    let submissionsAttempted = 0;
    let submissionsSucceeded = 0;
    let submissionsFailed = 0;

    // 1. Sync remote account submissions so dedup & eligibility counts reflect full account history
    const syncedCount = await this.syncRemoteHistory();
    if (syncedCount > 0) {
      this.log(`[sync] Synced ${syncedCount} remote submission(s) into local ledger.`);
    }

    // 2. Check Evidence Mining Terms before touching any submit route
    const termsCheck = await this.adapter.ensureTermsAccepted();
    this.log(`[terms] ${termsCheck.message}`);
    if (!termsCheck.accepted) {
      return {
        startedAt,
        finishedAt: new Date().toISOString(),
        dryRun: this.config.dryRun,
        marketsFetched: 0,
        marketsEligible: 0,
        marketsEvaluated: 0,
        sourcesHarvested: 0,
        sourcesVerified: 0,
        candidatesSkippedDedup: 0,
        candidatesSkippedLowSignal: 0,
        submissionsAttempted: 0,
        submissionsSucceeded: 0,
        submissionsFailed: 0,
        limits: null,
        eligibility: this.ledger.getEligibilityProgress(this.config.dryRun),
        actions: [
          {
            marketAddress: "terms",
            question: "Evidence Mining Pilot Terms",
            outcome: "skipped_terms",
            detail: termsCheck.message,
          },
        ],
      };
    }

    // 3. Check global account rate limits
    limits = await this.adapter.getLimits();
    this.log(
      `[limits] submitsLeftThisHour=${limits.submitsLeftThisHour} dailyCapLeft=${limits.dailyCapLeft}`,
    );
    if (limits.submitsLeftThisHour <= 0 || limits.dailyCapLeft <= 0) {
      this.log("[limits] Account quota exhausted for current window; skipping cycle.");
      return {
        startedAt,
        finishedAt: new Date().toISOString(),
        dryRun: this.config.dryRun,
        marketsFetched: 0,
        marketsEligible: 0,
        marketsEvaluated: 0,
        sourcesHarvested: 0,
        sourcesVerified: 0,
        candidatesSkippedDedup: 0,
        candidatesSkippedLowSignal: 0,
        submissionsAttempted: 0,
        submissionsSucceeded: 0,
        submissionsFailed: 0,
        limits,
        eligibility: this.ledger.getEligibilityProgress(this.config.dryRun),
        actions,
      };
    }

    // 4. Fetch competition markets feed (/markets.json or fixture)
    const markets = await this.adapter.fetchCompetitionMarkets();
    for (const m of markets) {
      this.ledger.upsertMarket(m);
    }

    const eligibility = this.ledger.getEligibilityProgress(this.config.dryRun);
    const existingCountByMarket = new Map<string, number>();
    const activeStanceByMarket = new Map<string, EvidenceDirection | null>();
    const firstSeenByMarket = new Map<string, string | null>();

    for (const m of markets) {
      const addr = m.address.toLowerCase();
      existingCountByMarket.set(
        addr,
        this.ledger.listSubmissions({ marketAddress: addr, includeDryRun: this.config.dryRun })
          .length,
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

    // Final rank incorporating live remainingOnMarket and judgementPotRemainingBaseUnits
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

    // 6. Mine, verify, deduplicate, evaluate, and submit
    const maxSubsThisCycle = Math.min(
      this.config.maxSubmissionsPerCycle,
      limits.submitsLeftThisHour,
      limits.dailyCapLeft,
    );

    let marketsEvaluated = 0;

    for (const target of selected) {
      if (this.stopRequested) break;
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

      try {
        // Sync per-market remote submissions just before harvesting to catch latest account writes
        const perMarketRemote = await this.adapter.listAllSubmissions({
          market: m.address,
          maxPages: 3,
        });
        for (const s of perMarketRemote) {
          this.ledger.syncRemoteSubmission(s, inferDirectionFromNote(s.note));
        }

        const { rawCount, verified } = await this.harvester.harvestAndVerify(m);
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

        const composed = await evaluateAndComposeEvidence({
          config: this.config,
          market: m,
          sources: verified,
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
            direction: composed.direction,
          });
          continue;
        }

        const existingEvidence = this.ledger.getExistingEvidenceForMarket(
          m.address,
          this.config.dryRun,
        );
        const activeStance = this.ledger.getActiveStanceForMarket(
          m.address,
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
        });

        if (dedup.isOpposingStance) {
          candidatesSkippedDedup += 1;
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
            { timeoutMs: 240_000 },
          );
        }

        submissionsSucceeded += 1;
        actions.push({
          marketAddress: m.address,
          question: m.question,
          outcome: this.config.dryRun ? "dry_run_composed" : "submitted",
          detail: this.config.dryRun
            ? `DRY-RUN composed (${composed.direction}, KL=${composed.evaluation.klDivergenceNats.toFixed(4)}, dP=${(composed.evaluation.deltaP * 100).toFixed(1)}pp, ${composed.verifiedQuotes.length} verified quote(s), ${composed.attachments.length} attachment(s))`
            : `Submitted ${finalSub.id} -> status=${finalSub.status} verdict=${finalSub.markets[0]?.verdict ?? "n/a"} bounty=${finalSub.markets[0]?.bounty?.amount ?? "0"}`,
          submissionId: finalSub.id,
          klNats: composed.evaluation.klDivergenceNats,
          deltaP: composed.evaluation.deltaP,
          direction: composed.direction,
          links: composed.links,
        });
      } catch (err) {
        submissionsFailed += 1;
        actions.push({
          marketAddress: m.address,
          question: m.question,
          outcome: "error",
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return {
      startedAt,
      finishedAt: new Date().toISOString(),
      dryRun: this.config.dryRun,
      marketsFetched: markets.length,
      marketsEligible: finalRanked.length,
      marketsEvaluated,
      sourcesHarvested,
      sourcesVerified,
      candidatesSkippedDedup,
      candidatesSkippedLowSignal,
      submissionsAttempted,
      submissionsSucceeded,
      submissionsFailed,
      limits,
      eligibility: this.ledger.getEligibilityProgress(this.config.dryRun),
      actions,
    };
  }

  async startLoop(): Promise<void> {
    this.log(
      `[daemon] Starting Delphi Evidence Miner (dryRun=${this.config.dryRun}, interval=${this.config.pollIntervalMs}ms, agentId=${this.config.agentId})`,
    );
    while (!this.stopRequested) {
      try {
        const report = await this.runCycle();
        this.log(
          `[daemon] Cycle finished: evaluated=${report.marketsEvaluated}, verifiedSources=${report.sourcesVerified}, submitted=${report.submissionsSucceeded}, eligibility=${report.eligibility.judgedSubmissions}/${report.eligibility.minJudgedRequired} judged across ${report.eligibility.distinctJudgedMarkets}/${report.eligibility.minMarketsRequired} markets.`,
        );
      } catch (err) {
        this.log(
          `[daemon] Cycle error: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (this.stopRequested) break;
      await new Promise((resolve) =>
        setTimeout(resolve, this.config.pollIntervalMs),
      );
    }
    this.log("[daemon] Stopped gracefully.");
  }
}
