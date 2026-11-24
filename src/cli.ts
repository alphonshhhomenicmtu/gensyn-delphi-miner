#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig, validateLiveConfig, type MinerConfig } from "./config.js";
import { SubmissionLedger } from "./storage/ledger.js";
import { DelphiEvidenceAdapter } from "./client/delphi-adapter.js";
import { AdaptiveRateLimiter, ResilientHttpClient } from "./client/rate-limiter.js";
import { TelemetryLogger, readHeartbeat, summarizeTelemetry } from "./observability/telemetry.js";
import { MultiSourceHarvester } from "./engine/harvester.js";
import { EvidenceMiningDaemon } from "./engine/daemon.js";
import { rankMarkets } from "./engine/ranker.js";
import { verifyAndFetchSource } from "./engine/verifier.js";
import { getInboxQueueStats } from "./engine/inbox-adapter.js";

function parseArgs(argv: string[]): {
  command: string;
  flags: Record<string, string | boolean>;
  positionals: string[];
} {
  const [command = "help", ...rest] = argv;
  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const next = rest[i + 1];
        if (next && !next.startsWith("--")) {
          flags[arg.slice(2)] = next;
          i += 1;
        } else {
          flags[arg.slice(2)] = true;
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { command, flags, positionals };
}

function buildRuntime(overrides: Partial<MinerConfig> = {}) {
  const config = loadConfig(overrides);
  const ledger = new SubmissionLedger(config.dataDir);
  const telemetry = new TelemetryLogger(config.dataDir, {
    enabled: config.enableTelemetry,
  });
  const httpClient = new ResilientHttpClient({
    maxRetries: 2,
    baseDelayMs: 250,
    maxDelayMs: 5_000,
    telemetry,
  });
  const rateLimiter = new AdaptiveRateLimiter({ telemetry });
  const adapter = new DelphiEvidenceAdapter({
    config,
    ledger,
    rateLimiter,
    httpClient,
    telemetry,
  });
  const harvester = new MultiSourceHarvester({
    userAgent: config.harvesterUserAgent,
    timeoutMs: config.harvesterTimeoutMs,
    maxSourcesPerMarket: config.harvesterMaxSourcesPerMarket,
    httpClient,
  });
  const daemon = new EvidenceMiningDaemon({
    config,
    adapter,
    ledger,
    harvester,
    telemetry,
  });
  return { config, ledger, telemetry, adapter, harvester, daemon };
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readSupervisorPid(dataDir: string): number | null {
  const pidPath = path.join(dataDir, "arena.pid");
  try {
    if (!fs.existsSync(pidPath)) return null;
    const n = Number(fs.readFileSync(pidPath, "utf8").trim());
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

function collectArenaStatusSnapshot(config: MinerConfig, ledger: SubmissionLedger) {
  const supervisorPid = readSupervisorPid(config.dataDir);
  const heartbeat = readHeartbeat(config.dataDir);
  const daemonPid = heartbeat?.pid ?? supervisorPid;
  const processAlive = daemonPid ? isPidAlive(daemonPid) : false;
  const heartbeatAgeSec = heartbeat?.lastHeartbeatAt
    ? Math.max(0, Math.round((Date.now() - Date.parse(heartbeat.lastHeartbeatAt)) / 1000))
    : null;

  const liveEligibility = ledger.getEligibilityProgress(false);
  const dryRunSubs = ledger
    .listSubmissions({ includeDryRun: true })
    .filter((s) => s.dryRun);
  const dlqStats = ledger.getDeadLetterStats();
  const seenHashesLive = ledger.getSeenHashCount(false);
  const seenHashesTotal = ledger.getSeenHashCount(true);
  const telemetry = summarizeTelemetry(config.dataDir, 8);
  const anomaliesCount = ledger.getAnomalyCount();
  const inboxStats = getInboxQueueStats(config.inboxDir);

  return {
    checkedAt: new Date().toISOString(),
    agentId: config.agentId,
    competitionSiteUrl: config.competitionSiteUrl,
    delphiApiUrl: config.delphiApiUrl,
    dryRunConfigured: config.dryRun,
    apiKeyConfigured: config.delphiApiKey.trim().length > 0,
    termsVersionConfigured: config.acceptTerms ?? null,
    supervisor: {
      pid: daemonPid,
      alive: processAlive,
      state: processAlive ? heartbeat?.state ?? "running" : heartbeat?.state ?? "stopped",
      uptimeSeconds: heartbeat?.uptimeSeconds ?? 0,
      cycleCount: heartbeat?.cycleCount ?? 0,
      consecutiveCycleErrors: heartbeat?.consecutiveCycleErrors ?? 0,
      heartbeatAgeSeconds: heartbeatAgeSec,
      lastError: heartbeat?.lastError ?? null,
      lastCycleSummary: heartbeat?.lastCycleSummary ?? null,
    },
    eligibility: liveEligibility,
    dryRunRecordCount: dryRunSubs.length,
    seenHashes: {
      live: seenHashesLive,
      total: seenHashesTotal,
    },
    deadLetterQueue: dlqStats,
    inbox: {
      enabled: config.enableInbox,
      ...inboxStats,
    },
    telemetry: {
      totalEvents: telemetry.totalEvents,
      cyclesCompleted: telemetry.cyclesCompleted,
      cycleErrors: telemetry.cycleErrors,
      httpRetries: telemetry.httpRetries,
      rateLimitsHit: telemetry.rateLimitsHit,
      circuitBreakerTrips: telemetry.circuitBreakerTrips,
      dedupBlocks: telemetry.dedupBlocks,
      dlqEnqueued: telemetry.dlqEnqueued,
      dlqReplayed: telemetry.dlqReplayed,
      inboxAccepted: telemetry.inboxAccepted,
      inboxRejected: telemetry.inboxRejected,
      lastEventAt: telemetry.lastEventAt,
    },
    loggedApiAnomalies: anomaliesCount,
    recentEvents: telemetry.recentEvents.slice(-5),
  };
}

function renderArenaStatusDashboard(
  snapshot: ReturnType<typeof collectArenaStatusSnapshot>,
): string {
  const e = snapshot.eligibility;
  const s = snapshot.supervisor;
  const dlq = snapshot.deadLetterQueue;
  const t = snapshot.telemetry;

  const healthTag = s.alive
    ? s.consecutiveCycleErrors > 0
      ? "DEGRADED (AUTO-RECOVERING)"
      : "HEALTHY (ONLINE)"
    : "OFFLINE";

  const lines: string[] = [
    "======================================================================",
    "  GENSYN DELPHI EVIDENCE MINER :: ARENA HEALTH & TELEMETRY MONITOR",
    "======================================================================",
    `Checked At (UTC) : ${snapshot.checkedAt}`,
    `Agent ID         : ${snapshot.agentId}`,
    `Mode             : ${snapshot.dryRunConfigured ? "DRY_RUN (simulation)" : "LIVE MINING"}`,
    `API Key Ready    : ${snapshot.apiKeyConfigured ? "YES" : "NO (set DELPHI_API_ACCESS_KEY)"}`,
    `Terms Version    : ${snapshot.termsVersionConfigured ?? "NOT SET (run accept-terms)"}`,
    `Competition Feed : ${snapshot.competitionSiteUrl}/markets.json`,
    `Delphi API       : ${snapshot.delphiApiUrl}`,
    "----------------------------------------------------------------------",
    `Supervisor       : ${healthTag} | state=${s.state} | pid=${s.pid ?? "n/a"} | uptime=${s.uptimeSeconds}s`,
    `Cycles           : completed=${s.cycleCount} | consecutiveErrors=${s.consecutiveCycleErrors} | hbAge=${s.heartbeatAgeSeconds ?? "n/a"}s`,
    s.lastCycleSummary
      ? `Last Cycle       : ${s.lastCycleSummary.durationMs}ms | markets=${s.lastCycleSummary.marketsEvaluated}/${s.lastCycleSummary.marketsFetched} | verified=${s.lastCycleSummary.sourcesVerified} | submitted=${s.lastCycleSummary.submissionsSucceeded} | dlqReplayed=${s.lastCycleSummary.dlqReplayed}`
      : "Last Cycle       : none recorded yet",
    ...(s.lastError ? [`Last Error       : ${s.lastError}`] : []),
    "----------------------------------------------------------------------",
    `Prize Gate       : ${e.qualifiedForPrizes ? "QUALIFIED" : "IN PROGRESS"} (${e.judgedSubmissions}/${e.minJudgedRequired} judged subs across ${e.distinctJudgedMarkets}/${e.minMarketsRequired} markets)`,
    `USDC.e Payouts   : paid=$${e.totalPaidUsdc.toFixed(2)} | held24h=$${e.totalHeldUsdc.toFixed(2)} | settlementUpTo=$${e.totalSettlementPotentialUsdc.toFixed(2)}`,
    `Ledger Counts    : liveSubs=${e.totalSubmissions} | dryRunSubs=${snapshot.dryRunRecordCount} | seenHashes=${snapshot.seenHashes.live} live (${snapshot.seenHashes.total} total)`,
    `Dead-Letter Q    : pending=${dlq.pending} | retrying=${dlq.retrying} | succeeded=${dlq.succeeded} | exhausted=${dlq.exhausted} | dead=${dlq.dead}`,
    `Scout Inbox      : enabled=${snapshot.inbox.enabled ? "yes" : "no"} | pending=${snapshot.inbox.pending} | accepted=${snapshot.inbox.accepted} | rejected=${snapshot.inbox.rejected}`,
    `Resilience Stats : retries=${t.httpRetries} | rateLimits429=${t.rateLimitsHit} | circuitTrips=${t.circuitBreakerTrips} | dedupBlocks=${t.dedupBlocks} | anomalies=${snapshot.loggedApiAnomalies}`,
    "----------------------------------------------------------------------",
    "Recent Telemetry Events:",
  ];

  if (snapshot.recentEvents.length === 0) {
    lines.push("  (no telemetry events recorded yet)");
  } else {
    for (const ev of snapshot.recentEvents) {
      lines.push(`  [${ev.ts}] ${ev.level.toUpperCase()} ${ev.event} ${JSON.stringify(ev.data)}`);
    }
  }
  lines.push("======================================================================");
  return lines.join("\n");
}

async function main(): Promise<void> {
  const { command, flags, positionals } = parseArgs(process.argv.slice(2));

  if (command === "help" || flags.help) {
    console.log(`Gensyn Delphi Autonomous Evidence Mining Agent

Commands:
  dry-run [--fixture <path>] [--max-markets N] [--max-submissions N] [--inbox-dir <path>]
                                                 Run one full mining cycle in DRY_RUN mode (never posts live)
  scan [--fixture <path>]                        Fetch and rank eligible competition markets by LMSR potential
  daemon [--once] [--dry-run] [--inbox-dir <path>] [--no-inbox]
                                                 Run the 24h autonomous mining supervisor daemon (polls inbox/pending/)
  ingest-inbox [--dry-run] [--fixture <path>] [--inbox-dir <path>] [--max-submissions N] [--watch [ms]] [--no-move]
                                                 Process Grok-8x scout JSON candidates from inbox/pending/ via single-writer gates
  arena-status [--json] [--watch [sec]]          Live health, eligibility, payout, DLQ, inbox & telemetry monitor
  status                                         Print compact JSON eligibility & ledger status
  sync                                           Sync account submission history from GET /v1/submissions
  accept-terms                                   Inspect GET /v1/terms and accept ONLY if ACCEPT_TERMS matches version
  verify-url <url> [--keywords "k1,k2"]          Run judge-fetchability & primary-source verification probe on a URL
`);
    return;
  }

  if (command === "verify-url") {
    const targetUrl = positionals[0];
    if (!targetUrl) {
      console.error('Usage: verify-url <url> [--keywords "word1,word2"]');
      process.exit(1);
    }
    const config = loadConfig();
    const keywords =
      typeof flags.keywords === "string"
        ? flags.keywords.split(",").map((k) => k.trim()).filter(Boolean)
        : [];
    const verified = await verifyAndFetchSource({
      raw: {
        url: targetUrl,
        title: targetUrl,
        sourceCategory: "public_api",
        publishedAt: null,
      },
      questionKeywords: keywords,
      userAgent: config.harvesterUserAgent,
      timeoutMs: config.harvesterTimeoutMs,
    });
    if (!verified) {
      console.error(`Verification failed for ${targetUrl}`);
      process.exit(1);
    }
    console.log(
      JSON.stringify(
        {
          canonicalUrl: verified.canonicalUrl,
          httpStatus: verified.httpStatus,
          contentType: verified.contentType,
          contentSha256: verified.contentSha256,
          publishedAt: verified.publishedAt,
          authorityScore: verified.authorityScore,
          judgeFetchability: verified.judgeFetchability,
          verifiedQuotes: verified.verifiedQuotes,
          structuredMetrics: verified.structuredMetrics.slice(0, 5),
        },
        null,
        2,
      ),
    );
    return;
  }

  const overrides: Partial<MinerConfig> = {};
  if (typeof flags.fixture === "string") {
    overrides.marketsFixturePath = flags.fixture;
  }
  if (typeof flags["max-markets"] === "string") {
    overrides.maxMarketsPerCycle = Number(flags["max-markets"]);
  }
  if (typeof flags["max-submissions"] === "string") {
    overrides.maxSubmissionsPerCycle = Number(flags["max-submissions"]);
  }
  if (typeof flags["inbox-dir"] === "string") {
    overrides.inboxDir = flags["inbox-dir"];
  }
  if (flags["no-inbox"]) {
    overrides.enableInbox = false;
  }
  if (command === "dry-run" || flags["dry-run"]) {
    overrides.dryRun = true;
  }

  const { config, ledger, adapter, daemon } = buildRuntime(overrides);
  try {
    if (command === "arena-status") {
      const renderOnce = () => {
        const snap = collectArenaStatusSnapshot(config, ledger);
        if (flags.json) {
          console.log(JSON.stringify(snap, null, 2));
        } else {
          console.log(renderArenaStatusDashboard(snap));
        }
      };

      if (flags.watch) {
        const sec =
          typeof flags.watch === "string" && Number.isFinite(Number(flags.watch))
            ? Math.max(2, Number(flags.watch))
            : 5;
        let stopWatch = false;
        process.on("SIGINT", () => {
          stopWatch = true;
        });
        while (!stopWatch) {
          console.clear();
          renderOnce();
          await new Promise((r) => setTimeout(r, sec * 1000));
        }
      } else {
        renderOnce();
      }
      return;
    }

    if (command === "status") {
      const liveEligibility = ledger.getEligibilityProgress(false);
      const dryRunSubs = ledger.listSubmissions({ includeDryRun: true }).filter((s) => s.dryRun);
      console.log(
        JSON.stringify(
          {
            agentId: config.agentId,
            delphiApiUrl: config.delphiApiUrl,
            dryRunConfigured: config.dryRun,
            liveEligibility,
            dryRunRecordCount: dryRunSubs.length,
            seenHashesTotal: ledger.getSeenHashCount(true),
            deadLetterQueue: ledger.getDeadLetterStats(),
            loggedApiAnomalies: ledger.getAnomalyCount(),
          },
          null,
          2,
        ),
      );
      return;
    }

    if (command === "accept-terms") {
      const outcome = await adapter.ensureTermsAccepted();
      console.log(JSON.stringify(outcome, null, 2));
      if (!outcome.accepted) process.exit(2);
      return;
    }

    if (command === "sync") {
      const count = await daemon.syncRemoteHistory();
      console.log(
        JSON.stringify(
          { synced: count, eligibility: ledger.getEligibilityProgress(false) },
          null,
          2,
        ),
      );
      return;
    }

    if (command === "scan") {
      const markets = await adapter.fetchCompetitionMarkets();
      const ranked = rankMarkets({
        markets,
        eligibility: ledger.getEligibilityProgress(config.dryRun),
        minYesOdds: config.minYesOdds,
        maxYesOdds: config.maxYesOdds,
      });
      console.log(
        JSON.stringify(
          ranked.map((r) => ({
            address: r.market.address,
            question: r.market.question,
            yesProbability: r.market.yesProbability,
            evidenceCutoffAt: r.market.evidenceCutoffAt,
            inSweetSpotBand: r.inSweetSpotBand,
            score: r.score,
          })),
          null,
          2,
        ),
      );
      return;
    }

    if (command === "dry-run") {
      const report = await daemon.runCycle();
      console.log(JSON.stringify(report, null, 2));
      return;
    }

    if (command === "ingest-inbox") {
      const issues = validateLiveConfig(config);
      if (issues.length > 0) {
        for (const issue of issues) console.error(`[config error] ${issue}`);
        process.exit(1);
      }
      const moveFiles = !flags["no-move"];
      const maxSubmissions =
        typeof flags["max-submissions"] === "string" &&
        Number.isFinite(Number(flags["max-submissions"]))
          ? Math.max(1, Number(flags["max-submissions"]))
          : undefined;

      if (flags.watch) {
        const intervalMs =
          typeof flags.watch === "string" && Number.isFinite(Number(flags.watch))
            ? Math.max(1_000, Number(flags.watch))
            : 5_000;
        let stopWatch = false;
        const onSignal = () => {
          stopWatch = true;
          daemon.requestStop();
        };
        process.on("SIGINT", onSignal);
        process.on("SIGTERM", onSignal);
        console.log(
          `[inbox] Watching ${config.inboxDir}/pending every ${intervalMs}ms (dryRun=${config.dryRun}, moveFiles=${moveFiles})...`,
        );
        while (!stopWatch) {
          const report = await daemon.processInboxOnce({
            maxSubmissions,
            moveFiles,
          });
          if (report.pendingFound > 0) {
            console.log(JSON.stringify(report, null, 2));
          }
          if (stopWatch) break;
          await new Promise((r) => setTimeout(r, intervalMs));
        }
      } else {
        const report = await daemon.processInboxOnce({
          maxSubmissions,
          moveFiles,
        });
        console.log(JSON.stringify(report, null, 2));
      }
      return;
    }

    if (command === "daemon") {
      const issues = validateLiveConfig(config);
      if (issues.length > 0) {
        for (const issue of issues) console.error(`[config error] ${issue}`);
        process.exit(1);
      }
      const onSignal = () => {
        console.log("\n[daemon] Shutdown signal received; finishing current step...");
        daemon.requestStop();
      };
      process.on("SIGINT", onSignal);
      process.on("SIGTERM", onSignal);

      if (flags.once) {
        const report = await daemon.runCycle();
        console.log(JSON.stringify(report, null, 2));
      } else {
        await daemon.startLoop();
      }
      return;
    }

    console.error(`Unknown command: ${command}. Run with --help for usage.`);
    process.exit(1);
  } finally {
    ledger.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.stack ?? err.message : String(err));
    process.exit(1);
  });
}
