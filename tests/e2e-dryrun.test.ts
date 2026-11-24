import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.js";
import { SubmissionLedger } from "../src/storage/ledger.js";
import { DelphiEvidenceAdapter } from "../src/client/delphi-adapter.js";
import { MultiSourceHarvester } from "../src/engine/harvester.js";
import { EvidenceMiningDaemon } from "../src/engine/daemon.js";

describe("End-to-end Evidence Mining dry-run pipeline", () => {
  it("runs a complete deterministic cycle and blocks duplicate submissions on the second cycle", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "delphi-e2e-"));
    const fixturePath = path.join(tmpDir, "markets.json");
    fs.writeFileSync(
      fixturePath,
      JSON.stringify({
        markets: [
          {
            address: "0x1111111111111111111111111111111111111111",
            question: "Will US Effective Federal Funds Rate stay above 3.0% before December 15, 2026?",
            status: "open",
            category: "economics",
            odds: { yes: 0.55, no: 0.45 },
            forecasterProbability: 0.50,
            evidenceCutoffAt: "2026-12-10T17:00:00Z",
            createdAt: "2026-11-24T01:00:00Z",
            rewardPotUsdc: 40,
            dataSources: ["https://fred.stlouisfed.org/graph/fredgraph.csv?id=FEDFUNDS"],
          },
        ],
      }),
    );

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("fredgraph.csv")) {
        return new Response(
          "observation_date,FEDFUNDS\n2026-09-01,4.50\n2026-10-01,4.33\n",
          { status: 200, headers: { "content-type": "text/csv" } },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const config = loadConfig({
      dryRun: true,
      marketsFixturePath: fixturePath,
      dataDir: tmpDir,
      maxMarketsPerCycle: 2,
      maxSubmissionsPerCycle: 2,
    });
    const ledger = new SubmissionLedger(tmpDir);
    const adapter = new DelphiEvidenceAdapter({ config, ledger, fetchFn: mockFetch });
    const harvester = new MultiSourceHarvester({
      userAgent: config.harvesterUserAgent,
      timeoutMs: 5000,
      maxSourcesPerMarket: 4,
      fetchFn: mockFetch,
    });
    const daemon = new EvidenceMiningDaemon({
      config,
      adapter,
      ledger,
      harvester,
      log: () => {},
      fetchFn: mockFetch,
    });

    // Cycle 1: harvests, verifies CSV, evaluates >3.0% YES shift, composes dry-run submission
    const cycle1 = await daemon.runCycle();
    expect(cycle1.marketsFetched).toBe(1);
    expect(cycle1.sourcesVerified).toBeGreaterThanOrEqual(1);
    expect(cycle1.submissionsSucceeded).toBe(1);
    expect(cycle1.actions[0]?.outcome).toBe("dry_run_composed");
    expect(cycle1.actions[0]?.direction).toBe("YES");

    // Cycle 2: semantic/URL dedup MUST block resubmitting the exact same fact!
    const cycle2 = await daemon.runCycle();
    expect(cycle2.submissionsSucceeded).toBe(0);
    expect(cycle2.candidatesSkippedDedup).toBe(1);
    expect(cycle2.actions[0]?.outcome).toBe("skipped_dedup");

    ledger.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
