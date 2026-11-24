#!/usr/bin/env node
/**
 * Standalone CLI helper for the DH-002 Grok-8x -> Gensyn Delphi file-based inbox adapter.
 *
 * Reads candidate JSON files from inbox/pending/, runs full schema validation,
 * primary-URL verification (rejecting X/Twitter primary URLs without verifiable
 * backing primary URLs), SimHash64 dedup (hamming <= 5) against SQLite history,
 * 3-slot/market cap enforcement, and calibrated KL gating (>=0.015 in-band /
 * >=0.0375 out-of-band), then atomically moves processed files into
 * inbox/accepted/ or inbox/rejected/ with exact machine-readable receipt JSON.
 *
 * Examples:
 *   npx tsx scripts/ingest-inbox.ts --dry-run --fixture fixtures/sample-markets.json
 *   npx tsx scripts/ingest-inbox.ts --dry-run --fixture fixtures/sample-markets.json --inbox-dir ./inbox
 *   npx tsx scripts/ingest-inbox.ts --watch 5000
 */
import path from "node:path";
import { loadConfig, validateLiveConfig, type MinerConfig } from "../src/config.js";
import { SubmissionLedger } from "../src/storage/ledger.js";
import { TelemetryLogger } from "../src/observability/telemetry.js";
import { AdaptiveRateLimiter, ResilientHttpClient } from "../src/client/rate-limiter.js";
import { DelphiEvidenceAdapter } from "../src/client/delphi-adapter.js";
import { MultiSourceHarvester } from "../src/engine/harvester.js";
import { EvidenceMiningDaemon } from "../src/engine/daemon.js";
import { ensureInboxDirs, getInboxQueueStats } from "../src/engine/inbox-adapter.js";

function parseFlags(argv: string[]): Record<string, string | boolean> {
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") {
      flags.help = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const next = argv[i + 1];
        if (next && !next.startsWith("--")) {
          flags[arg.slice(2)] = next;
          i += 1;
        } else {
          flags[arg.slice(2)] = true;
        }
      }
    }
  }
  return flags;
}

function printUsage(): void {
  console.log(`Gensyn Delphi Grok-8x Inbox Ingestion CLI

Usage:
  npx tsx scripts/ingest-inbox.ts [options]

Options:
  --dry-run                Run full validation, verify-url, SimHash64 dedup & KL gates without live POST /v1/submissions
  --fixture <path>         Use a local markets JSON fixture (e.g., fixtures/sample-markets.json) for pre-launch testing
  --inbox-dir <path>       Path to inbox directory containing pending/, accepted/, rejected/ (default: ./inbox)
  --data-dir <path>        Override SQLite/JSONL ledger directory (default: ./data)
  --max-submissions <N>    Maximum accepted submissions per ingestion pass (default: MAX_SUBMISSIONS_PER_CYCLE)
  --watch [ms]             Poll inbox/pending/ continuously every [ms] milliseconds (default: 5000)
  --no-move                Inspect and validate pending files without moving them out of inbox/pending/
  --status                 Print current inbox queue counts (pending/accepted/rejected) and exit
  -h, --help               Show this help text

Pre-Launch Dry-Run Example:
  npx tsx scripts/ingest-inbox.ts --dry-run --fixture fixtures/sample-markets.json
`);
}

async function main(): Promise<void> {
  const flags = parseFlags(process.argv.slice(2));
  if (flags.help) {
    printUsage();
    return;
  }

  const overrides: Partial<MinerConfig> = {};
  if (flags["dry-run"]) overrides.dryRun = true;
  if (typeof flags.fixture === "string") overrides.marketsFixturePath = flags.fixture;
  if (typeof flags["inbox-dir"] === "string") {
    overrides.inboxDir = path.resolve(flags["inbox-dir"]);
  }
  if (typeof flags["data-dir"] === "string") {
    overrides.dataDir = path.resolve(flags["data-dir"]);
  }
  if (
    typeof flags["max-submissions"] === "string" &&
    Number.isFinite(Number(flags["max-submissions"]))
  ) {
    overrides.maxSubmissionsPerCycle = Math.max(1, Number(flags["max-submissions"]));
  }

  const config = loadConfig(overrides);
  ensureInboxDirs(config.inboxDir);

  if (flags.status) {
    console.log(JSON.stringify(getInboxQueueStats(config.inboxDir), null, 2));
    return;
  }

  const issues = validateLiveConfig(config);
  if (issues.length > 0) {
    for (const issue of issues) {
      console.error(`[config error] ${issue}`);
    }
    process.exit(1);
  }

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

  const moveFiles = !flags["no-move"];

  try {
    if (flags.watch) {
      const intervalMs =
        typeof flags.watch === "string" && Number.isFinite(Number(flags.watch))
          ? Math.max(1_000, Number(flags.watch))
          : 5_000;
      let stopped = false;
      const onSignal = () => {
        stopped = true;
        daemon.requestStop();
      };
      process.on("SIGINT", onSignal);
      process.on("SIGTERM", onSignal);

      console.error(
        `[ingest-inbox] Watching ${config.inboxDir}/pending every ${intervalMs}ms (dryRun=${config.dryRun}, moveFiles=${moveFiles})...`,
      );
      while (!stopped) {
        const report = await daemon.processInboxOnce({
          maxSubmissions: config.maxSubmissionsPerCycle,
          moveFiles,
        });
        if (report.pendingFound > 0) {
          console.log(JSON.stringify(report, null, 2));
        }
        if (stopped) break;
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
      }
    } else {
      const report = await daemon.processInboxOnce({
        maxSubmissions: config.maxSubmissionsPerCycle,
        moveFiles,
      });
      console.log(JSON.stringify(report, null, 2));
    }
  } finally {
    ledger.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
