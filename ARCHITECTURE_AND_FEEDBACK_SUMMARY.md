# Gensyn Delphi Agent Arena — Architecture & Judging Readiness Summary

**Project:** `gensyn-delphi-evidence-miner` (`v1.1.0`)  
**SDK:** `@gensyn-ai/gensyn-delphi-sdk@^2.4.0` (`Node.js >= 22.13.0`, TypeScript, built-in `node:sqlite`)  
**Pre-Registered Payout Wallet:** `0x57A46E4E5F538452E4D672EF9D48e3e90E10A81C`  
**Competition Track:** Gensyn Delphi Agent Arena: Evidence Mining ($7,250 USDC.e Prize Pool + 5× $250 USDC.e Feedback Bounties)

---

## 1. System Architecture

### (a) 24/7 Autonomous Supervisor, DLQ, Circuit Breaker & Canonical-URL Dedup

```text
  Competition Feed (/markets.json) + Delphi /v1/* + Grok-8x Scout Inbox (inbox/pending/)
                                          │
                                          ▼
  ┌───────────────────────────────────────────────────────────────────────────────────┐
  │ 1. EvidenceMiningDaemon (src/engine/daemon.ts) & launch-arena.sh                  │
  │    • Crash-restarting 24/7 loop with atomic data/heartbeat.json telemetry         │
  │    • Single-writer SQLite WAL ledger (src/storage/ledger.ts) + JSONL audit logs   │
  └───────────────────────────────────────┬───────────────────────────────────────────┘
                                          │
          ┌───────────────────────────────┼───────────────────────────────┐
          ▼                               ▼                               ▼
  ┌───────────────────┐         ┌───────────────────┐         ┌───────────────────┐
  │ 2. Resilient HTTP │         │ 3. Verifier &     │         │ 4. Multi-Layer    │
  │  & Rate Limiter   │         │  Quality Scorer   │         │  Deduplication    │
  │                   │         │                   │         │                   │
  │ • DomainToken     │         │ • Live HTTP 2xx   │         │ • canonicalizeUrl │
  │   BucketLimiter   │         │   + SHA-256       │         │   + URL hash      │
  │ • Per-host        │         │ • Verbatim quote  │         │ • content_sha256  │
  │   circuit breaker │         │   substring QC    │         │ • fact_hash       │
  │   (4 fails -> 45s)│         │ • Non-steering &  │         │ • SimHash64       │
  │ • Retry-After +   │         │   <= 3-item cap   │         │   (hamming <= 5)  │
  │   jittered backoff│         │ • Judge excerpt   │         │ • Anti-self-cancel│
  │   on 429 / 5xx    │         │   attachments     │         │   stance lock     │
  └─────────┬─────────┘         └─────────┬─────────┘         └─────────┬─────────┘
            │                             │                             │
            └─────────────────────────────┼─────────────────────────────┘
                                          ▼
  ┌───────────────────────────────────────────────────────────────────────────────────┐
  │ 5. Persisted Idempotency & Dead-Letter Queue (dead_letter_queue in SQLite)        │
  │    • Pre-flight idempotency_key persisted before POST /v1/submissions             │
  │    • Retryable faults enqueued with attempt_count, max_attempts=5, next_retry_at  │
  │    • Automatic DLQ replay on subsequent cycles with identical Idempotency-Key     │
  └───────────────────────────────────────────────────────────────────────────────────┘
```

- **24/7 Autonomous Supervisor (`src/engine/daemon.ts`, `scripts/launch-arena.sh`):** Runs `EvidenceMiningDaemon` with atomic `data/heartbeat.json` updates, structured `telemetry.jsonl` logging, and single-writer `SubmissionLedger` (`data/ledger.sqlite` in `PRAGMA journal_mode = WAL` + `data/submissions.jsonl` + `data/seen-hashes.jsonl`).
- **Dead-Letter Queue (`dead_letter_queue` in `src/storage/ledger.ts`):** Every `POST /v1/submissions` generates and persists an `idempotency_key` prior to transmission. Retryable network/5xx/rate-limit failures are stored in `dead_letter_queue` (`attempt_count`, `max_attempts`, `next_retry_at`, `payload_json`, `attachments_json`) and replayed automatically in subsequent cycles with the exact same `Idempotency-Key`, preventing both dropped submissions and duplicate charges.
- **Per-Domain Token Buckets & Circuit Breaker (`src/client/rate-limiter.ts`):** `DomainTokenBucketLimiter` enforces per-hostname capacity/refill budgets (`DEFAULT_DOMAIN_LIMITS` for `delphi.fyi`, `fred.stlouisfed.org`, `api.llama.fi`, `api.coingecko.com`, `api.binance.com`, `api.hyperliquid.xyz`, `gamma-api.polymarket.com`, `efts.sec.gov`, etc.). `ResilientHttpClient` honors `Retry-After`, applies jittered exponential backoff on `429`/`5xx`, and trips a per-host circuit breaker (`circuitFailureThreshold = 4`, `circuitOpenMs = 45_000`) to isolate flaky upstream hosts without stalling the cycle.
- **Canonical-URL & Multi-Layer Deduplication (`src/engine/dedup.ts`, `src/engine/quality-scorer.ts`, `src/engine/verifier.ts`):**
  1. **Canonical URL Dedup:** `canonicalizeUrl()` normalizes schemes, hosts, tracking parameters, and trailing slashes; `computeCanonicalUrlHash()` blocks re-submission of the same primary URL on a market.
  2. **Content & Fact Hashes:** `content_sha256` and `fact_hash` (`buildFactFingerprint()` over entities, numbers, dates, tokens, and trigrams) persisted in SQLite `seen_evidence_hashes` and `data/seen-hashes.jsonl`.
  3. **Near-Duplicate & Stance Guards:** 64-bit SimHash (`computeSimHash64` / `hammingDistanceHex64 <= 5`), Jaccard similarity checks, and an anti-self-cancellation directional lock that prevents opposing-side submissions from canceling active leaderboard positions (while permitting re-entry if prior submissions were finalized as `duplicate` / `irrelevant` / `not_accepted`).
  4. **Scout Inbox & Sponsor Guardrails (`src/engine/inbox-adapter.ts`):** Atomically ingests `inbox/pending/*.json`, enforces live `verifyAndFetchSource` re-verification, blocks social-only primary URLs (`x.com`, `twitter.com`, `t.co`, `reddit.com`) without non-social backing sources, blocks judge-steering or bloated text, and enforces the strict `note + links[] + files[] <= 3` item cap.

---

### (b) Live Mainnet Qualification & Operational Track Record

Earlier cut, `npm run arena:status` at `2026-11-26T18:26:10.890Z`. The 2026-11-27 readout that replaces these counts is in the README and in `DELPHI_FEEDBACK_SUBMISSION.md`: **57/57** Vitest, **37/10** judged across **22** markets, **51** live submissions, harvester on all **27** feed markets.

| Metric | Observed Live Value | Requirement / Target | Status |
| --- | --- | --- | --- |
| **Supervisor State** | `HEALTHY (ONLINE)`, `pid=66142`, `uptime=22055s` (~6.1h) | Unattended 24/7 operation | PASS |
| **Completed Cycles** | `67` cycles (`64+` threshold exceeded) | Sustained multi-hour operation | PASS |
| **Consecutive Errors** | `0` (`lastError: null`) | `0` consecutive cycle errors | PASS |
| **Judged Submissions** | `16 / 10` judged (`15+` exceeded) | `>= 10` judged submissions | **QUALIFIED** |
| **Distinct Markets** | `16 / 3` markets (`15+` exceeded) | `>= 3` distinct markets | **QUALIFIED** |
| **Live Ledger Submissions** | `24` live submissions (`0` dry-run) | Real mainnet submissions | PASS |
| **Settlement Exposure** | `settlementUpTo=$45.00` | Active market settlement upside | ACTIVE |
| **Dead-Letter Queue** | `pending=0`, `retrying=0`, `succeeded=15`, `exhausted=0` | Zero stuck DLQ items | PASS |
| **HTTP 429 Rate Limits** | `rateLimits429=0` (`retries=1308`, `circuitTrips=394`) | Zero 429 violations | PASS |
| **Dedup Protection** | `dedupBlocks=665` | Zero redundant spam | PASS |
| **Scout Inbox** | `pending=0`, `accepted=14`, `rejected=12` | Clean atomic processing | PASS |

---

### (c) Five Submitted API & SDK Engineering Feedback Reports (5× $250 Feedback Bounty)

Prepared in `docs/feedback-pack-20261126.json` (and dispatched via `scripts/submit-feedback-pack.mjs` to `POST https://feedback.delphi.fyi/v1/feedback` using `X-Request-Id` and `cf-ray` telemetry captured during live mainnet execution — no credentials or keys included):

1. **`api` — `EvidenceClient` & `/v1/limits` Runtime/Type Defects:**
   - `GET /v1/limits` returns `dailyCapLeft` as a base-unit `string` (`"1000000000"`) and `dailyCapResetAt: null`, contradicting `EvidenceLimits` TypeScript definitions (`number` and `string`) and omitting `submitsPerHour`, `submissionsPerMarket`, and `requestId`.
   - Undocumented `1 (note) + links + files <= 3` total-item cap returns `400 invalid_request` when following `SubmitEvidenceParams` JSDoc (`/** Up to 3 files. */`).
   - `EvidenceClient` initialized without `/v1` hits an HTML 404 and mislabels it as `code: "server_error"`.
   - Observed live judging latency (`308s–1,434s`) exceeds `waitForSubmission()`'s `300s` default timeout while polling every `2s` without honoring `judgingEstimateSeconds`.
   - 64-character filename truncation strips the `.pdf` extension instead of preserving the suffix.

2. **`markets` — `entry-state` `restricted: true` Ambiguity & `/markets.json` Drift:**
   - `GET /v1/markets/:addr/entry-state` returns `restricted: true` alongside `canSubmit: true` on open, untouched Wave-1 markets without JSDoc or docs, causing defensive agents to self-lock out of 100% of markets.
   - `https://competition.delphi.fyi/markets.json` serves static `pots.judgement` (`"20000000"`) even when `/entry-state` shows drained pots, omits `ETag`/`Cache-Control` (preventing `304 Not Modified` polling), and diverges from `DelphiClient.listMarkets()` (`address` vs `id`) with no exported `CompetitionMarket` type in the SDK.

3. **`judging` — Undocumented `duplicate` vs `irrelevant` Slot-Accounting Asymmetry:**
   - Live `GET /v1/submissions` + `/entry-state` cross-checks prove `verdict: "duplicate"` refunds the per-market slot (`remainingOnMarket: 1`) whereas `verdict: "irrelevant"` permanently burns it (`cap_reached`, `remainingOnMarket: 0`), yet both return identical `status: "judged"` and `markets[0].status: "not_accepted"` with no `slotConsumed` / `slotRefunded` boolean.

4. **`rewards` — `zeroPayReason: "below_minimum"` Opacity & `RateLimit-*` Collisions:**
   - Three accepted primary-source macro submissions on untouched `$20.00` pots returned `bounty: { amount: "0", state: "none" }` with `zeroPayReason: "below_minimum"` and zero numeric diagnostics (no `minimumBountyBaseUnits`, `computedBountyBaseUnits`, or `beliefImpactBand`), burning the sole Restricted-tier slot without calibration feedback.
   - Sequential GETs showed oscillating `RateLimit-Remaining` (`85 -> 87 -> 86`) and a naming collision where `entry-state.rateLimit.resetAt` reports the hourly submission reset rather than the 100 req/min HTTP rate-limit window.

5. **`docs` — `@gensyn-ai/gensyn-delphi-sdk@2.4.0/2.4.1` Packaging & Auth Gaps:**
   - `POST /v1/terms/acceptance` requires `{"termsVersion": "<version>"}` while `docs.delphi.fyi` only documents `acceptTerms(version)`.
   - `README.md` omits `EvidenceClient` API reference, omits `X-Agent-Harness` / `X-Agent-Model` headers (triggering `X-Delphi-Warnings`), and links to `examples/evidence-starter/` which is excluded from the published npm tarball.
   - Top-level `dotenvConfig()` in `dist/client/DelphiClient.js` mutates `process.env` at import time; `requestId?: string` is missing from `EvidenceClient` TypeScript interfaces; `TokenClient` accepts an unused `getGatewayAddress` callback; and `feedback.delphi.fyi` uses `x-api-key` + `wallet` instead of `Authorization: Bearer` with no SDK wrapper.

---

## 2. DoraHacks & Delphi Judging Readiness Checklist

- [x] **Secret & Runtime Hygiene (`.gitignore` & `git ls-files`):** `.env`, `.env.local`, `data/`, `dist/`, `*.sqlite*`, `*.jsonl`, `*.log`, `inbox/pending/*.json`, `inbox/accepted/*.json`, and `inbox/rejected/*.json` are strictly excluded from git. Verified zero sensitive files tracked in `git ls-files`.
- [x] **Automated Test Suite (`npm test`):** `vitest run` on 2026-11-27 — **10 files, 57 tests, all passed** (dedup, verifier, quality scorer, evaluator including Unicode `≥`/`≤`, connectors, client/ledger, e2e dry-run, chaos resilience, ranker, inbox adapter).
- [x] **Type Safety & Build (`npm run typecheck && npm run build`):** `tsc --noEmit -p tsconfig.json` and `tsc -p tsconfig.json` exit `0` with zero errors.
- [x] **Live mainnet qualification (2026-11-27T15:47:50Z):** QUALIFIED, `37/10` judged submissions across `22/3` markets, `51` live submissions, `0` dry-run, DLQ `succeeded=36` / `exhausted=0`, `consecutiveErrors=0`. The `pid=66142` / `16/10` line above is the 2026-11-26 cut.
- [x] **Payout & Compliance Metadata:** Pre-registered wallet `0x57A46E4E5F538452E4D672EF9D48e3e90E10A81C`, Pilot Terms `2026-11-18` accepted, and all 5 Feedback Bounty engineering reports documented with live `X-Request-Id` evidence.
- [ ] **Git Commit Before Final Repo Freeze/Push:** Working tree currently has uncommitted improvements (`src/client/delphi-adapter.ts`, `src/engine/*`, `src/storage/ledger.ts`, `tests/*`, `docs/`, `scripts/`, `ARCHITECTURE_AND_FEEDBACK_SUMMARY.md`). Stage and commit non-secret source/docs before pushing to a public DoraHacks repository.
