import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type {
  CompetitionMarket,
  EligibilityProgress,
  EvidenceDirection,
  ExistingMarketEvidence,
  LedgerSubmissionRecord,
  VerifiedSource,
} from "../types.js";
import type { Submission } from "@gensyn-ai/gensyn-delphi-sdk";

const MIN_JUDGED_FOR_PRIZES = 10;
const MIN_MARKETS_FOR_PRIZES = 3;

export class SubmissionLedger {
  private readonly db: DatabaseSync;
  private readonly jsonlPath: string;

  constructor(dataDir: string, opts: { inMemory?: boolean } = {}) {
    fs.mkdirSync(dataDir, { recursive: true });
    const dbPath = opts.inMemory ? ":memory:" : path.join(dataDir, "ledger.sqlite");
    this.jsonlPath = path.join(dataDir, "submissions.jsonl");
    this.db = new DatabaseSync(dbPath);
    if (!opts.inMemory) {
      this.db.exec("PRAGMA journal_mode = WAL;");
    }
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS markets (
        address TEXT PRIMARY KEY,
        question TEXT NOT NULL,
        status TEXT NOT NULL,
        category TEXT NOT NULL,
        yes_probability REAL NOT NULL,
        forecaster_yes_probability REAL,
        evidence_cutoff_at TEXT NOT NULL,
        judgement_pot_usdc REAL,
        remaining_on_market INTEGER,
        raw_json TEXT NOT NULL,
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS submissions (
        local_id TEXT PRIMARY KEY,
        idempotency_key TEXT UNIQUE NOT NULL,
        remote_submission_id TEXT UNIQUE,
        market_address TEXT NOT NULL,
        direction TEXT NOT NULL,
        status TEXT NOT NULL,
        verdict TEXT,
        reason TEXT,
        note TEXT NOT NULL,
        links_json TEXT NOT NULL,
        files_json TEXT NOT NULL,
        bounty_amount_base_units TEXT,
        bounty_state TEXT,
        settlement_up_to_base_units TEXT,
        zero_pay_reason TEXT,
        prior_yes REAL,
        posterior_yes REAL,
        kl_nats REAL,
        request_id TEXT,
        warnings TEXT,
        dry_run INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_submissions_market
        ON submissions (market_address);
      CREATE INDEX IF NOT EXISTS idx_submissions_status
        ON submissions (status);

      CREATE TABLE IF NOT EXISTS verified_sources (
        content_sha256 TEXT PRIMARY KEY,
        canonical_url TEXT NOT NULL,
        original_url TEXT NOT NULL,
        source_category TEXT NOT NULL,
        title TEXT NOT NULL,
        published_at TEXT,
        fetched_at TEXT NOT NULL,
        http_status INTEGER NOT NULL,
        judge_fetchable INTEGER NOT NULL,
        excerpt_text TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS api_anomalies (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        recorded_at TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        status_code INTEGER,
        error_code TEXT,
        request_id TEXT,
        warnings TEXT,
        message TEXT NOT NULL
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  upsertMarket(
    market: CompetitionMarket,
    remainingOnMarket?: number | null,
    judgementPotUsdc?: number | null,
  ): void {
    const now = new Date().toISOString();
    const addr = market.address.toLowerCase();
    const pot = judgementPotUsdc ?? market.judgementPotRemainingUsdc;
    this.db
      .prepare(
        `
      INSERT INTO markets (
        address, question, status, category, yes_probability,
        forecaster_yes_probability, evidence_cutoff_at, judgement_pot_usdc,
        remaining_on_market, raw_json, first_seen_at, last_seen_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(address) DO UPDATE SET
        question = excluded.question,
        status = excluded.status,
        category = excluded.category,
        yes_probability = excluded.yes_probability,
        forecaster_yes_probability = excluded.forecaster_yes_probability,
        evidence_cutoff_at = excluded.evidence_cutoff_at,
        judgement_pot_usdc = COALESCE(excluded.judgement_pot_usdc, markets.judgement_pot_usdc),
        remaining_on_market = COALESCE(excluded.remaining_on_market, markets.remaining_on_market),
        raw_json = excluded.raw_json,
        last_seen_at = excluded.last_seen_at
    `,
      )
      .run(
        addr,
        market.question,
        market.status,
        market.category,
        market.yesProbability,
        market.forecasterYesProbability,
        market.evidenceCutoffAt,
        pot,
        remainingOnMarket ?? null,
        JSON.stringify(market.raw),
        now,
        now,
      );
  }

  getMarketFirstSeenAt(address: string): string | null {
    const row = this.db
      .prepare("SELECT first_seen_at FROM markets WHERE address = ?")
      .get(address.toLowerCase()) as { first_seen_at: string } | undefined;
    return row?.first_seen_at ?? null;
  }

  recordVerifiedSource(source: VerifiedSource): void {
    this.db
      .prepare(
        `
      INSERT INTO verified_sources (
        content_sha256, canonical_url, original_url, source_category,
        title, published_at, fetched_at, http_status, judge_fetchable, excerpt_text
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(content_sha256) DO UPDATE SET
        fetched_at = excluded.fetched_at,
        judge_fetchable = excluded.judge_fetchable
    `,
      )
      .run(
        source.contentSha256,
        source.canonicalUrl,
        source.originalUrl,
        source.sourceCategory,
        source.title,
        source.publishedAt,
        source.fetchedAt,
        source.httpStatus,
        source.judgeFetchability.fetchable ? 1 : 0,
        source.normalizedText.slice(0, 4000),
      );
  }

  recordApiAnomaly(entry: {
    endpoint: string;
    statusCode?: number | null;
    errorCode?: string | null;
    requestId?: string | null;
    warnings?: string | null;
    message: string;
  }): void {
    this.db
      .prepare(
        `
      INSERT INTO api_anomalies (
        recorded_at, endpoint, status_code, error_code, request_id, warnings, message
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `,
      )
      .run(
        new Date().toISOString(),
        entry.endpoint,
        entry.statusCode ?? null,
        entry.errorCode ?? null,
        entry.requestId ?? null,
        entry.warnings ?? null,
        entry.message,
      );
  }

  /**
   * Persist an Idempotency-Key BEFORE invoking POST /v1/submissions so timeout retries
   * reuse the exact same key and never burn a second slot on the market.
   */
  reserveSubmissionIntent(params: {
    idempotencyKey: string;
    marketAddress: string;
    direction: EvidenceDirection;
    note: string;
    links: string[];
    files: Array<{ name: string | null; contentType: string; sizeBytes: number }>;
    priorYes: number;
    posteriorYes: number;
    klNats: number;
    dryRun: boolean;
  }): LedgerSubmissionRecord {
    const existing = this.getSubmissionByIdempotencyKey(params.idempotencyKey);
    if (existing) return existing;

    const now = new Date().toISOString();
    const localId = `loc_${crypto.randomUUID()}`;
    const status = params.dryRun ? "dry_run" : "pending_send";
    const addr = params.marketAddress.toLowerCase();

    this.db
      .prepare(
        `
      INSERT INTO submissions (
        local_id, idempotency_key, remote_submission_id, market_address, direction,
        status, note, links_json, files_json, prior_yes, posterior_yes, kl_nats,
        dry_run, created_at, updated_at
      ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
      )
      .run(
        localId,
        params.idempotencyKey,
        addr,
        params.direction,
        status,
        params.note,
        JSON.stringify(params.links),
        JSON.stringify(params.files),
        params.priorYes,
        params.posteriorYes,
        params.klNats,
        params.dryRun ? 1 : 0,
        now,
        now,
      );

    const record = this.getSubmissionByIdempotencyKey(params.idempotencyKey)!;
    this.appendJsonl({ event: params.dryRun ? "dry_run_composed" : "intent_reserved", record });
    return record;
  }

  updateFromRemoteSubmission(
    idempotencyKey: string,
    submission: Submission,
    meta: { requestId?: string; warnings?: string } = {},
  ): LedgerSubmissionRecord {
    const now = new Date().toISOString();
    const primaryMarket = submission.markets[0];
    this.db
      .prepare(
        `
      UPDATE submissions SET
        remote_submission_id = ?,
        status = ?,
        verdict = ?,
        reason = ?,
        bounty_amount_base_units = ?,
        bounty_state = ?,
        settlement_up_to_base_units = ?,
        zero_pay_reason = ?,
        request_id = COALESCE(?, request_id),
        warnings = COALESCE(?, warnings),
        updated_at = ?
      WHERE idempotency_key = ?
    `,
      )
      .run(
        submission.id,
        submission.status,
        primaryMarket?.verdict ?? null,
        primaryMarket?.reason ?? null,
        primaryMarket?.bounty?.amount ?? null,
        primaryMarket?.bounty?.state ?? null,
        primaryMarket?.settlementUpTo ?? null,
        primaryMarket?.zeroPayReason ?? null,
        meta.requestId ?? null,
        meta.warnings ?? null,
        now,
        idempotencyKey,
      );

    const record = this.getSubmissionByIdempotencyKey(idempotencyKey)!;
    this.appendJsonl({ event: "submission_updated", record });
    return record;
  }

  /**
   * Sync remote submissions fetched from GET /v1/submissions so deduplication and
   * eligibility counts stay consistent even across multiple machines or restarts.
   */
  syncRemoteSubmission(submission: Submission, inferredDirection: EvidenceDirection = "NEUTRAL"): void {
    const primaryMarket = submission.markets[0];
    const marketAddr = (primaryMarket?.marketAddress ?? "unknown").toLowerCase();
    const existing = this.db
      .prepare("SELECT idempotency_key FROM submissions WHERE remote_submission_id = ?")
      .get(submission.id) as { idempotency_key: string } | undefined;

    if (existing) {
      this.updateFromRemoteSubmission(existing.idempotency_key, submission);
      return;
    }

    const now = new Date().toISOString();
    const syntheticKey = `remote_${submission.id}`;
    const localId = `rem_${submission.id}`;
    this.db
      .prepare(
        `
      INSERT OR IGNORE INTO submissions (
        local_id, idempotency_key, remote_submission_id, market_address, direction,
        status, verdict, reason, note, links_json, files_json,
        bounty_amount_base_units, bounty_state, settlement_up_to_base_units,
        zero_pay_reason, dry_run, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
    `,
      )
      .run(
        localId,
        syntheticKey,
        submission.id,
        marketAddr,
        inferredDirection,
        submission.status,
        primaryMarket?.verdict ?? null,
        primaryMarket?.reason ?? null,
        submission.note ?? "",
        JSON.stringify(submission.links ?? []),
        JSON.stringify(submission.files ?? []),
        primaryMarket?.bounty?.amount ?? null,
        primaryMarket?.bounty?.state ?? null,
        primaryMarket?.settlementUpTo ?? null,
        primaryMarket?.zeroPayReason ?? null,
        submission.createdAt || now,
        now,
      );
  }

  getSubmissionByIdempotencyKey(idempotencyKey: string): LedgerSubmissionRecord | null {
    const row = this.db
      .prepare("SELECT * FROM submissions WHERE idempotency_key = ?")
      .get(idempotencyKey) as Record<string, unknown> | undefined;
    return row ? this.mapSubmissionRow(row) : null;
  }

  listSubmissions(opts: { marketAddress?: string; includeDryRun?: boolean } = {}): LedgerSubmissionRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (opts.marketAddress) {
      clauses.push("market_address = ?");
      params.push(opts.marketAddress.toLowerCase());
    }
    if (!opts.includeDryRun) {
      clauses.push("dry_run = 0");
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM submissions ${where} ORDER BY created_at DESC`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSubmissionRow(r));
  }

  getExistingEvidenceForMarket(
    marketAddress: string,
    includeDryRun = false,
  ): ExistingMarketEvidence[] {
    return this.listSubmissions({ marketAddress, includeDryRun }).map((r) => ({
      submissionId: r.remoteSubmissionId ?? r.localId,
      marketAddress: r.marketAddress,
      direction: r.direction,
      status: r.status,
      note: r.note,
      links: r.links,
      createdAt: r.createdAt,
    }));
  }

  /**
   * Returns our active directional stance on a market so we never self-cancel
   * by submitting opposing evidence on both sides of the same market.
   */
  getActiveStanceForMarket(
    marketAddress: string,
    includeDryRun = false,
  ): EvidenceDirection | null {
    const subs = this.listSubmissions({ marketAddress, includeDryRun }).filter(
      (s) =>
        s.direction !== "NEUTRAL" &&
        s.status !== "rejected" &&
        s.status !== "failed" &&
        s.status !== "unmatched",
    );
    if (subs.length === 0) return null;
    return subs[0]!.direction;
  }

  getEligibilityProgress(includeDryRun = false): EligibilityProgress {
    const all = this.listSubmissions({ includeDryRun });
    const judged = all.filter((s) => s.status === "judged");
    const distinctMarkets = new Set(judged.map((s) => s.marketAddress));

    let heldBase = 0n;
    let paidBase = 0n;
    let settlementUpToBase = 0n;
    for (const s of all) {
      if (s.bountyAmountBaseUnits && /^\d+$/.test(s.bountyAmountBaseUnits)) {
        const amt = BigInt(s.bountyAmountBaseUnits);
        if (s.bountyState === "held") heldBase += amt;
        if (s.bountyState === "paid") paidBase += amt;
      }
      if (s.settlementUpToBaseUnits && /^\d+$/.test(s.settlementUpToBaseUnits)) {
        settlementUpToBase += BigInt(s.settlementUpToBaseUnits);
      }
    }

    const judgedCount = judged.length;
    const distinctCount = distinctMarkets.size;
    return {
      judgedSubmissions: judgedCount,
      distinctJudgedMarkets: distinctCount,
      minJudgedRequired: MIN_JUDGED_FOR_PRIZES,
      minMarketsRequired: MIN_MARKETS_FOR_PRIZES,
      qualifiedForPrizes:
        judgedCount >= MIN_JUDGED_FOR_PRIZES && distinctCount >= MIN_MARKETS_FOR_PRIZES,
      remainingSubmissionsToQualify: Math.max(0, MIN_JUDGED_FOR_PRIZES - judgedCount),
      remainingMarketsToQualify: Math.max(0, MIN_MARKETS_FOR_PRIZES - distinctCount),
      totalSubmissions: all.length,
      totalHeldUsdc: Number(heldBase) / 1e6,
      totalPaidUsdc: Number(paidBase) / 1e6,
      totalSettlementPotentialUsdc: Number(settlementUpToBase) / 1e6,
    };
  }

  getAnomalyCount(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) as c FROM api_anomalies")
      .get() as { c: number };
    return row.c;
  }

  private mapSubmissionRow(row: Record<string, unknown>): LedgerSubmissionRecord {
    return {
      localId: String(row.local_id),
      idempotencyKey: String(row.idempotency_key),
      remoteSubmissionId: row.remote_submission_id ? String(row.remote_submission_id) : null,
      marketAddress: String(row.market_address),
      direction: String(row.direction) as EvidenceDirection,
      status: String(row.status) as LedgerSubmissionRecord["status"],
      verdict: row.verdict ? String(row.verdict) : null,
      reason: row.reason ? String(row.reason) : null,
      note: String(row.note),
      links: JSON.parse(String(row.links_json)) as string[],
      files: JSON.parse(String(row.files_json)) as LedgerSubmissionRecord["files"],
      bountyAmountBaseUnits: row.bounty_amount_base_units
        ? String(row.bounty_amount_base_units)
        : null,
      bountyState: row.bounty_state ? String(row.bounty_state) : null,
      settlementUpToBaseUnits: row.settlement_up_to_base_units
        ? String(row.settlement_up_to_base_units)
        : null,
      zeroPayReason: row.zero_pay_reason ? String(row.zero_pay_reason) : null,
      priorYes: row.prior_yes !== null && row.prior_yes !== undefined ? Number(row.prior_yes) : null,
      posteriorYes:
        row.posterior_yes !== null && row.posterior_yes !== undefined
          ? Number(row.posterior_yes)
          : null,
      klNats: row.kl_nats !== null && row.kl_nats !== undefined ? Number(row.kl_nats) : null,
      requestId: row.request_id ? String(row.request_id) : null,
      warnings: row.warnings ? String(row.warnings) : null,
      dryRun: Number(row.dry_run) === 1,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private appendJsonl(entry: Record<string, unknown>): void {
    const line = JSON.stringify({ loggedAt: new Date().toISOString(), ...entry });
    fs.appendFileSync(this.jsonlPath, `${line}\n`, "utf8");
  }
}
