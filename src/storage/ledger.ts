import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type {
  CompetitionMarket,
  DeadLetterRecord,
  DeadLetterStats,
  EligibilityProgress,
  EvidenceDirection,
  ExistingMarketEvidence,
  LedgerSubmissionRecord,
  SeenEvidenceHashRecord,
  VerifiedSource,
} from "../types.js";
import type { Submission } from "@gensyn-ai/gensyn-delphi-sdk";

const MIN_JUDGED_FOR_PRIZES = 10;
const MIN_MARKETS_FOR_PRIZES = 3;

/**
 * A local send with no remote id locks stance only while it is still in flight.
 * Older `pending_send` rows are orphans: the POST never landed, and the server
 * still reports a full slot budget. They must not freeze the market on YES/NO.
 */
export const STANCE_LOCK_IN_FLIGHT_MS = 10 * 60 * 1000;

export class SubmissionLedger {
  private readonly db: DatabaseSync;
  private readonly jsonlPath: string;
  private readonly seenHashesJsonlPath: string;

  constructor(dataDir: string, opts: { inMemory?: boolean } = {}) {
    fs.mkdirSync(dataDir, { recursive: true });
    const dbPath = opts.inMemory ? ":memory:" : path.join(dataDir, "ledger.sqlite");
    this.jsonlPath = path.join(dataDir, "submissions.jsonl");
    this.seenHashesJsonlPath = path.join(dataDir, "seen-hashes.jsonl");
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

      CREATE TABLE IF NOT EXISTS seen_evidence_hashes (
        id TEXT PRIMARY KEY,
        market_address TEXT NOT NULL,
        content_sha256 TEXT NOT NULL,
        canonical_url_hash TEXT NOT NULL,
        fact_hash TEXT NOT NULL,
        simhash64 TEXT NOT NULL,
        canonical_url TEXT NOT NULL,
        direction TEXT NOT NULL,
        quality_score REAL NOT NULL,
        dry_run INTEGER NOT NULL DEFAULT 0,
        recorded_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_seen_hashes_market
        ON seen_evidence_hashes (market_address);
      CREATE INDEX IF NOT EXISTS idx_seen_hashes_sha
        ON seen_evidence_hashes (content_sha256);
      CREATE INDEX IF NOT EXISTS idx_seen_hashes_url
        ON seen_evidence_hashes (canonical_url_hash);
      CREATE INDEX IF NOT EXISTS idx_seen_hashes_fact
        ON seen_evidence_hashes (fact_hash);

      CREATE TABLE IF NOT EXISTS dead_letter_queue (
        id TEXT PRIMARY KEY,
        idempotency_key TEXT UNIQUE NOT NULL,
        market_address TEXT NOT NULL,
        remote_submission_id TEXT,
        payload_json TEXT NOT NULL,
        attachments_json TEXT NOT NULL,
        error_code TEXT,
        error_message TEXT NOT NULL,
        attempt_count INTEGER NOT NULL DEFAULT 1,
        max_attempts INTEGER NOT NULL DEFAULT 5,
        next_retry_at TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_dlq_status_retry
        ON dead_letter_queue (status, next_retry_at);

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

  /**
   * Persist seen evidence hashes in both SQLite and append-only JSONL
   * so exact/near-duplicate evidence is permanently suppressed across restarts.
   */
  recordSeenEvidenceHash(params: {
    marketAddress: string;
    contentSha256: string;
    canonicalUrlHash: string;
    factHash: string;
    simhash64: string;
    canonicalUrl: string;
    direction: EvidenceDirection;
    qualityScore: number;
    dryRun: boolean;
  }): SeenEvidenceHashRecord {
    const now = new Date().toISOString();
    const id = `sh_${crypto.randomUUID()}`;
    const addr = params.marketAddress.toLowerCase();
    this.db
      .prepare(
        `
      INSERT INTO seen_evidence_hashes (
        id, market_address, content_sha256, canonical_url_hash, fact_hash,
        simhash64, canonical_url, direction, quality_score, dry_run, recorded_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
      )
      .run(
        id,
        addr,
        params.contentSha256,
        params.canonicalUrlHash,
        params.factHash,
        params.simhash64,
        params.canonicalUrl,
        params.direction,
        params.qualityScore,
        params.dryRun ? 1 : 0,
        now,
      );

    const record: SeenEvidenceHashRecord = {
      id,
      marketAddress: addr,
      contentSha256: params.contentSha256,
      canonicalUrlHash: params.canonicalUrlHash,
      factHash: params.factHash,
      simhash64: params.simhash64,
      canonicalUrl: params.canonicalUrl,
      direction: params.direction,
      qualityScore: params.qualityScore,
      dryRun: params.dryRun,
      recordedAt: now,
    };

    try {
      fs.appendFileSync(
        this.seenHashesJsonlPath,
        `${JSON.stringify(record)}\n`,
        "utf8",
      );
    } catch {
      // Best-effort JSONL mirror; SQLite holds authoritative copy.
    }
    return record;
  }

  listSeenEvidenceHashes(opts: {
    marketAddress?: string;
    includeDryRun?: boolean;
  } = {}): SeenEvidenceHashRecord[] {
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
      .prepare(`SELECT * FROM seen_evidence_hashes ${where} ORDER BY recorded_at DESC`)
      .all(...params) as Array<Record<string, unknown>>;

    return rows.map((row) => ({
      id: String(row.id),
      marketAddress: String(row.market_address),
      contentSha256: String(row.content_sha256),
      canonicalUrlHash: String(row.canonical_url_hash),
      factHash: String(row.fact_hash),
      simhash64: String(row.simhash64),
      canonicalUrl: String(row.canonical_url),
      direction: String(row.direction) as EvidenceDirection,
      qualityScore: Number(row.quality_score),
      dryRun: Number(row.dry_run) === 1,
      recordedAt: String(row.recorded_at),
    }));
  }

  getSeenHashCount(includeDryRun = false): number {
    const where = includeDryRun ? "" : "WHERE dry_run = 0";
    const row = this.db
      .prepare(`SELECT COUNT(*) as c FROM seen_evidence_hashes ${where}`)
      .get() as { c: number };
    return row.c;
  }

  /**
   * Enqueue a retryable submission failure into the persisted Dead-Letter Queue.
   * Reuses idempotency_key so retries NEVER burn a duplicate per-market slot.
   */
  enqueueDeadLetter(params: {
    idempotencyKey: string;
    marketAddress: string;
    remoteSubmissionId?: string | null;
    payloadJson: string;
    attachmentsJson: string;
    errorCode?: string | null;
    errorMessage: string;
    maxAttempts?: number;
    nextRetryAt: string;
  }): DeadLetterRecord {
    const now = new Date().toISOString();
    const addr = params.marketAddress.toLowerCase();
    const existing = this.db
      .prepare("SELECT * FROM dead_letter_queue WHERE idempotency_key = ?")
      .get(params.idempotencyKey) as Record<string, unknown> | undefined;

    if (existing) {
      const nextAttempt = Number(existing.attempt_count) + 1;
      const maxAttempts = params.maxAttempts ?? Number(existing.max_attempts);
      const nextStatus = nextAttempt >= maxAttempts ? "exhausted" : "pending";
      this.db
        .prepare(
          `
        UPDATE dead_letter_queue SET
          remote_submission_id = COALESCE(?, remote_submission_id),
          error_code = ?,
          error_message = ?,
          attempt_count = ?,
          next_retry_at = ?,
          status = ?,
          updated_at = ?
        WHERE idempotency_key = ?
      `,
        )
        .run(
          params.remoteSubmissionId ?? null,
          params.errorCode ?? null,
          params.errorMessage,
          nextAttempt,
          params.nextRetryAt,
          nextStatus,
          now,
          params.idempotencyKey,
        );
      return this.getDeadLetterByIdempotencyKey(params.idempotencyKey)!;
    }

    const id = `dlq_${crypto.randomUUID()}`;
    this.db
      .prepare(
        `
      INSERT INTO dead_letter_queue (
        id, idempotency_key, market_address, remote_submission_id,
        payload_json, attachments_json, error_code, error_message,
        attempt_count, max_attempts, next_retry_at, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 'pending', ?, ?)
    `,
      )
      .run(
        id,
        params.idempotencyKey,
        addr,
        params.remoteSubmissionId ?? null,
        params.payloadJson,
        params.attachmentsJson,
        params.errorCode ?? null,
        params.errorMessage,
        params.maxAttempts ?? 5,
        params.nextRetryAt,
        now,
        now,
      );

    this.appendJsonl({
      event: "dlq_enqueued",
      id,
      idempotencyKey: params.idempotencyKey,
      marketAddress: addr,
      errorCode: params.errorCode ?? null,
      errorMessage: params.errorMessage,
      nextRetryAt: params.nextRetryAt,
    });
    return this.getDeadLetterByIdempotencyKey(params.idempotencyKey)!;
  }

  getDeadLetterByIdempotencyKey(idempotencyKey: string): DeadLetterRecord | null {
    const row = this.db
      .prepare("SELECT * FROM dead_letter_queue WHERE idempotency_key = ?")
      .get(idempotencyKey) as Record<string, unknown> | undefined;
    return row ? this.mapDeadLetterRow(row) : null;
  }

  /**
   * Close retries already resolved by Delphi, even if their backoff has not elapsed.
   * A rejected submission is terminal, not a successful judgment.
   */
  reconcileTerminalDeadLetters(): void {
    this.db
      .prepare(
        `
      UPDATE dead_letter_queue
      SET status = 'succeeded', updated_at = ?
      WHERE status IN ('pending', 'retrying', 'exhausted', 'dead')
        AND EXISTS (
          SELECT 1 FROM submissions
          WHERE submissions.idempotency_key = dead_letter_queue.idempotency_key
            AND submissions.dry_run = 0
            AND submissions.status IN ('judged', 'rejected')
        )
    `,
      )
      .run(new Date().toISOString());
  }

  listDueDeadLetters(nowIso = new Date().toISOString(), limit = 5): DeadLetterRecord[] {
    const rows = this.db
      .prepare(
        `
      SELECT * FROM dead_letter_queue
      WHERE status = 'pending' AND next_retry_at <= ?
      ORDER BY next_retry_at ASC
      LIMIT ?
    `,
      )
      .all(nowIso, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapDeadLetterRow(r));
  }

  markDeadLetterStatus(
    id: string,
    status: DeadLetterRecord["status"],
    opts: {
      errorMessage?: string;
      errorCode?: string | null;
      nextRetryAt?: string;
      incrementAttempt?: boolean;
    } = {},
  ): void {
    const now = new Date().toISOString();
    const row = this.db
      .prepare("SELECT attempt_count, max_attempts FROM dead_letter_queue WHERE id = ?")
      .get(id) as { attempt_count: number; max_attempts: number } | undefined;
    if (!row) return;

    const nextAttempt = opts.incrementAttempt ? row.attempt_count + 1 : row.attempt_count;
    const effectiveStatus =
      status === "pending" && nextAttempt >= row.max_attempts ? "exhausted" : status;

    this.db
      .prepare(
        `
      UPDATE dead_letter_queue SET
        status = ?,
        attempt_count = ?,
        error_code = COALESCE(?, error_code),
        error_message = COALESCE(?, error_message),
        next_retry_at = COALESCE(?, next_retry_at),
        updated_at = ?
      WHERE id = ?
    `,
      )
      .run(
        effectiveStatus,
        nextAttempt,
        opts.errorCode ?? null,
        opts.errorMessage ?? null,
        opts.nextRetryAt ?? null,
        now,
        id,
      );
  }

  getDeadLetterStats(): DeadLetterStats {
    const rows = this.db
      .prepare("SELECT status, COUNT(*) as c FROM dead_letter_queue GROUP BY status")
      .all() as Array<{ status: string; c: number }>;
    const stats: DeadLetterStats = {
      pending: 0,
      retrying: 0,
      succeeded: 0,
      exhausted: 0,
      dead: 0,
      total: 0,
    };
    for (const r of rows) {
      const count = Number(r.c);
      stats.total += count;
      if (r.status === "pending") stats.pending = count;
      else if (r.status === "retrying") stats.retrying = count;
      else if (r.status === "succeeded") stats.succeeded = count;
      else if (r.status === "exhausted") stats.exhausted = count;
      else if (r.status === "dead") stats.dead = count;
    }
    return stats;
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

  listRecentAnomalies(limit = 5): Array<{
    recordedAt: string;
    endpoint: string;
    statusCode: number | null;
    errorCode: string | null;
    requestId: string | null;
    warnings: string | null;
    message: string;
  }> {
    const rows = this.db
      .prepare("SELECT * FROM api_anomalies ORDER BY id DESC LIMIT ?")
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      recordedAt: String(r.recorded_at),
      endpoint: String(r.endpoint),
      statusCode: r.status_code !== null && r.status_code !== undefined ? Number(r.status_code) : null,
      errorCode: r.error_code ? String(r.error_code) : null,
      requestId: r.request_id ? String(r.request_id) : null,
      warnings: r.warnings ? String(r.warnings) : null,
      message: String(r.message),
    }));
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

  private static readonly SLOT_CONSUMING_SUBMISSIONS_SQL = `(
    (
      LOWER(TRIM(status)) IN ('pending_send', 'dry_run', 'pending', 'queued', 'judging', 'accepted')
      AND LOWER(TRIM(COALESCE(verdict, ''))) NOT IN ('duplicate', 'irrelevant', 'not_accepted', 'rejected', 'failed', 'unmatched')
    )
    OR (
      LOWER(TRIM(status)) = 'judged'
      AND LOWER(TRIM(COALESCE(verdict, ''))) IN ('accepted', 'dry_run_accepted')
    )
  )`;

  /**
   * Count per-market submissions that consume a slot on Delphi (accepted or pending/in-flight).
   * Finalized 'duplicate' and 'not_accepted' verdicts (plus rejected/failed/unmatched rows)
   * do NOT consume remote remainingOnMarket and must not locally block breaking catalysts.
   */
  countSlotConsumingSubmissions(opts: {
    marketAddress: string;
    includeDryRun?: boolean;
  }): number {
    const clauses: string[] = [
      "market_address = ?",
      SubmissionLedger.SLOT_CONSUMING_SUBMISSIONS_SQL,
    ];
    if (!opts.includeDryRun) {
      clauses.push("dry_run = 0");
    }
    const row = this.db
      .prepare(`SELECT COUNT(*) as c FROM submissions WHERE ${clauses.join(" AND ")}`)
      .get(opts.marketAddress.toLowerCase()) as { c: number } | undefined;
    return Number(row?.c ?? 0);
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
   * Stance lock is stricter than slot accounting.
   * A remote id locks only when the server row is still live: not rejected,
   * failed, unmatched, or judged duplicate / irrelevant / not_accepted.
   * A local row with no remote id locks only while the send is in flight
   * (created_at strictly younger than {@link STANCE_LOCK_IN_FLIGHT_MS}).
   * Stale orphaned `pending_send` rows do not lock.
   */
  private static readonly STANCE_LOCKING_SUBMISSIONS_SQL = `(
    (
      remote_submission_id IS NOT NULL
      AND TRIM(remote_submission_id) != ''
      AND LOWER(TRIM(status)) NOT IN ('rejected', 'failed', 'unmatched', 'duplicate')
      AND LOWER(TRIM(COALESCE(verdict, ''))) NOT IN (
        'duplicate', 'irrelevant', 'not_accepted', 'rejected', 'failed', 'unmatched'
      )
      AND (
        LOWER(TRIM(status)) != 'judged'
        OR LOWER(TRIM(COALESCE(verdict, ''))) IN ('accepted', 'dry_run_accepted')
      )
    )
    OR (
      (remote_submission_id IS NULL OR TRIM(remote_submission_id) = '')
      AND LOWER(TRIM(status)) IN ('pending_send', 'pending', 'queued', 'judging', 'dry_run')
      AND LOWER(TRIM(COALESCE(verdict, ''))) NOT IN (
        'duplicate', 'irrelevant', 'not_accepted', 'rejected', 'failed', 'unmatched'
      )
      AND created_at > ?
    )
  )`;

  /**
   * Returns our active directional stance on a market so we never self-cancel
   * by submitting opposing evidence on both sides of the same market.
   * `nowMs` is injectable so tests can age a `pending_send` row past the
   * in-flight window without rewriting SQLite.
   */
  getActiveStanceForMarket(
    marketAddress: string,
    includeDryRun = false,
    nowMs = Date.now(),
  ): EvidenceDirection | null {
    const inFlightCutoff = new Date(nowMs - STANCE_LOCK_IN_FLIGHT_MS).toISOString();
    const clauses: string[] = [
      "market_address = ?",
      "UPPER(TRIM(direction)) IN ('YES', 'NO')",
      SubmissionLedger.STANCE_LOCKING_SUBMISSIONS_SQL,
    ];
    const params: Array<string | number> = [marketAddress.toLowerCase(), inFlightCutoff];
    if (!includeDryRun) {
      clauses.push("dry_run = 0");
    }
    const row = this.db
      .prepare(
        `SELECT UPPER(TRIM(direction)) as direction FROM submissions WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(...params) as { direction: EvidenceDirection } | undefined;
    return row?.direction ?? null;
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

  private mapDeadLetterRow(row: Record<string, unknown>): DeadLetterRecord {
    return {
      id: String(row.id),
      idempotencyKey: String(row.idempotency_key),
      marketAddress: String(row.market_address),
      remoteSubmissionId: row.remote_submission_id ? String(row.remote_submission_id) : null,
      payloadJson: String(row.payload_json),
      attachmentsJson: String(row.attachments_json),
      errorCode: row.error_code ? String(row.error_code) : null,
      errorMessage: String(row.error_message),
      attemptCount: Number(row.attempt_count),
      maxAttempts: Number(row.max_attempts),
      nextRetryAt: String(row.next_retry_at),
      status: String(row.status) as DeadLetterRecord["status"],
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private appendJsonl(entry: Record<string, unknown>): void {
    const line = JSON.stringify({ loggedAt: new Date().toISOString(), ...entry });
    fs.appendFileSync(this.jsonlPath, `${line}\n`, "utf8");
  }
}
