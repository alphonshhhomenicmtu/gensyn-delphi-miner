#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { loadConfig, validateLiveConfig, type MinerConfig } from "./config.js";
import { SubmissionLedger } from "./storage/ledger.js";
import { DelphiEvidenceAdapter } from "./client/delphi-adapter.js";
import { MultiSourceHarvester } from "./engine/harvester.js";
import { EvidenceMiningDaemon } from "./engine/daemon.js";
import { rankMarkets } from "./engine/ranker.js";
import { verifyAndFetchSource } from "./engine/verifier.js";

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
  const adapter = new DelphiEvidenceAdapter({ config, ledger });
  const harvester = new MultiSourceHarvester({
    userAgent: config.harvesterUserAgent,
    timeoutMs: config.harvesterTimeoutMs,
    maxSourcesPerMarket: config.harvesterMaxSourcesPerMarket,
  });
  const daemon = new EvidenceMiningDaemon({
    config,
    adapter,
    ledger,
    harvester,
  });
  return { config, ledger, adapter, harvester, daemon };
}

async function main(): Promise<void> {
  const { command, flags, positionals } = parseArgs(process.argv.slice(2));

  if (command === "help" || flags.help) {
    console.log(`Gensyn Delphi Autonomous Evidence Mining Agent

Commands:
  dry-run [--fixture <path>] [--max-markets N]   Run one full mining cycle in DRY_RUN mode (never posts live)
  scan [--fixture <path>]                        Fetch and rank eligible competition markets by LMSR potential
  daemon [--once]                                Run the autonomous mining daemon (requires DRY_RUN=false for live posts)
  status                                         Print eligibility progress (10 judged / 3 markets), payouts & ledger stats
  sync                                           Sync account submission history from GET /v1/submissions
  accept-terms                                   Inspect GET /v1/terms and accept ONLY if ACCEPT_TERMS matches version
  verify-url <url> [--keywords "k1,k2"]          Run judge-fetchability & primary-source verification probe on a URL
`);
    return;
  }

  if (command === "verify-url") {
    const targetUrl = positionals[0];
    if (!targetUrl) {
      console.error("Usage: verify-url <url> [--keywords \"word1,word2\"]");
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
  if (command === "dry-run") {
    overrides.dryRun = true;
  }

  const { config, ledger, adapter, daemon } = buildRuntime(overrides);
  try {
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
      console.log(JSON.stringify({ synced: count, eligibility: ledger.getEligibilityProgress(false) }, null, 2));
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
