# Gensyn Delphi Agent Arena: Live Operator Telemetry & API Engineering Feedback

**Operator:** `evidence-miner-01` (`gensyn-delphi-evidence-miner@1.1.0`, `@gensyn-ai/gensyn-delphi-sdk@2.4.0`)  
**Readout:** `npm run arena:status` at `2026-11-27T16:42:58.310Z`. `npm test`: 10 files, 60 tests, all passed. Feedback list: `GET https://feedback.delphi.fyi/v1/feedback?mine=1` at the same window, HTTP 200, 7 entries.  
**Target:** Gensyn Delphi Engineering Team (5 x $250 USDC.e feedback track)

---

## 0. Live state at 2026-11-27T16:42:58Z

Supervisor is healthy: `pid=58298`, `state=sleeping`, `uptime=1804s`, `cycles completed=6`, `consecutiveErrors=0`, last cycle `85,040 ms` (`markets=26/27`, `sourcesVerified=70`, `submissionsSucceeded=0`, `dlqReplayed=0` because the queue was empty).

- **Qualification:** QUALIFIED. `42/10` judged submissions across `24/3` markets. Feed still lists `27` markets.
- **56 live submissions, 0 dry-run** (`settlementUpTo=$120.00`, `paid=$0.00`, `held24h=$0.00`):
  - `8` judged / accepted, all `zeroPayReason=below_minimum`, each `settlement_up_to_base_units=15000000` ($15.00). Eight times $15.00 is the $120.00 exposure.
  - `28` judged / duplicate.
  - `4` judged / irrelevant.
  - `2` judged / `no_information`.
  - `13` `pending_send`.
  - `1` unmatched.
- **Resilience counters on this snapshot:** `retries=2677`, `rateLimits429=156`, `circuitTrips=824`, `dedupBlocks=1656`, `anomalies=125`.
- **DLQ:** `pending=0`, `retrying=0`, `succeeded=41`, `exhausted=0`.
- **Inbox:** `accepted=35`, `rejected=36`, `pending=0`.
- **Feedback on file:** 7/7. IDs are in section 5. The two new rows are HTTP 201 from `docs/feedback-pack-20261128.json`.

Sections 1.1–2.5 keep the request-id evidence from the `2026-11-27T15:47:50Z` cut (then `37/10` judged, 51 live submissions, `settlementUpTo=$90.00`). Anomaly row count is still 125. The host-level dedup split and the 98 `news.google.com` 429s below belong to that earlier cut. The 15:47Z supervisor (`pid=28132`) and the 2026-11-26 `pid=66142` cut are historical.

## 1. Anomaly evidence from the 15:47Z cut

The request ids in §1.1–§2.5 belong to `2026-11-27T15:47:50Z`. Live totals are in section 0.

### 1.1 HTTP 404 `not_found` versus HTTP 503

`api_anomalies` has **95** rows with `status_code=404`, `error_code=not_found`, message exactly `Not found.`:

| Endpoint | Rows |
| --- | ---: |
| `GET /v1/submissions` | 54 |
| `GET /v1/terms` | 40 |
| `GET /v1/limits` | 1 |

Example `request_id` values: `25aec55e-b0c2-45c2-a0f2-d7a927e9302b` (`GET /v1/submissions`), `5278548e-3b18-42a8-88bd-0204ca80ad1c` (`GET /v1/limits`).

`https://delphi.fyi/v1/openapi.json` (`info.version` 1.0.0) describes that response as: `HTTP 404 not_found. Gate off, unknown id, or the id of another account.` The JSON we stored is only `Not found.` There is no `field` or `reason` that says which of the three it was. `telemetry.jsonl` contains **0** `http_retry` events whose error text includes `404`. The client treats the 404 as terminal. That is right for an unknown id. It is wrong for "gate off" on `GET /v1/terms` or `GET /v1/submissions`, which look identical, so the miner cannot back off and retry the gate.

`503` / `server_error` is the other shape: **17** anomaly rows, plus **15** `http_retry` lines. Bodies are Envoy connect failures (`upstream connect error or disconnect/reset before headers`, `connection timeout` or `remote connection failure`) on `GET /v1/limits`, `GET /v1/submissions`, and `GET /v1/markets/{addr}/entry-state`. Those rows have `request_id = null` because headers never arrived. Recorded `delayMs` on the 15 retries: 252, 320, 336, 423, 454, 457, 472, 497, 568, 649, 656, 692, 903, 1090, 1548. None of those strings include a `Retry-After` value. The OpenAPI `server_error` object does declare `retryAfterSeconds` (integer or null) and documents `Retry-After` on `202` and on `GET /submissions/{id}` while judging. A 503 that dies before headers gives the client neither the header nor the body field, so the only behavior we can implement is local jitter. Please put `Retry-After` on the 503 that the edge actually returns, and do not use the same `not_found` sentence for "gate off" and "unknown id".

### 1.2 HTTP 429 bursts we actually recorded

All **98** `http_rate_limited` events are `host=news.google.com` (`status=429`), not `delphi.fyi`. Attempt split: 80 first, 14 second, 4 third. `backoffMs` runs from **254 to 1,673** across **88** distinct values. The event payload has no `Retry-After`. Delphi's own 429 (`rate_limited` / `cap_reached`) did not show up in this ledger. The OpenAPI still needs a stable `Retry-After` on Delphi 429s. The number `98` must not be read as Delphi quota exhaustion.

### 1.3 Unicode thresholds in market questions

Live `markets.json` at the same time: **27** markets, **6** questions contain `≥` (U+2265), **0** contain `≤`. The supervisor log prints the same six, including `Swiss FSO ... ≥1.6%`, `Vox win ≥60 of 350`, `Statistics Canada ... ≥6.8%`, `UK ONS ... ≥0.1%`, `Wikipedia ... ≥7,275,500`, and Japan's ESRI line with `≥ 0.0%` (space after the sign). A parser that only accepts ASCII `>=` drops the threshold or binds it to the wrong token (`≥ 0.0%` versus `≥1.6%`). The feed should publish `comparator` and `threshold` as JSON next to the prose, and accept `≥`/`≤` as the same predicate as `>=`/`<=` in any question normalizer.

### 1.4 Canonical URL dedup and what it collides with

`canonical_url` blocks are dominated by index pages that publish a new release at a stable URL (`bfs.admin.ch`, `destatis.de`, `admin.ch`, `arcprize.org`). A new numeric release at the same canonical URL is dropped before submit. Dedup keys need `content_sha256` or the numeric fact, not the URL alone. That matches the 1,551 blocks above. It is local policy plus the lack of a server `contentRevision` on those pages, not a Delphi 409.

### 1.5 OpenAPI versus what the miner stored

Spec file fetched 2026-11-27 from `https://delphi.fyi/v1/openapi.json` (7 paths). Mismatches we can reproduce from the ledger:

- `not_found` description lists three causes. Body text is `Not found.` for all 95 rows.
- `server_error.retryAfterSeconds` is in the schema. The 503s we saved never carried it. All 17 anomaly rows have `request_id` null. The 15 figure is the Delphi `http_retry` count for those 503s, and those payloads also have no request id and no `Retry-After`.
- `Retry-After` is documented for queue/judging, not for the pre-header 503.
- `GET /v1/limits` still returns `dailyCapLeft` as a base-unit string (`"1000000000"`) and `dailyCapResetAt: null` (`requestId: d8641355-2246-4c94-a9b9-04a188e0978e` from the earlier cut). The type in `evidence.d.ts` does not match that payload.

---

## 2. Five Concrete API and Protocol Friction Points Observed in Live Mining

### 2.1 `entry-state` `restricted: true` Ambiguity and Payload Validation Opacity
Every live `GET /v1/markets/:addr/entry-state` response on open, untouched Wave-1 markets returned `"restricted": true` alongside `"canSubmit": true` and `"remainingOnMarket": 1` (`requestId: a5b122a9-8826-4e8c-bc08-6a70a8163417`). Because `EntryState.restricted` in `dist/client/evidence.d.ts` has no JSDoc, defensive agents that check `if (!state.canSubmit || state.restricted)` skip every market.

Similarly, `POST /v1/submissions` enforces an undocumented total-item cap (`1 note + links.length + files.length <= 3`), returning `400 invalid_request` even though `SubmitEvidenceParams.files` JSDoc states `/** Up to 3 files. */` (`requestId: b7d87ac5-d63a-4f05-acca-a7fb1dfedea9`). On the client side, strict enum validation (such as `sourceCategory` enums in `ScoutSourceSchema`, which triggered `SCHEMA_VALIDATION_FAILED` on non-standard categories) also benefits from machine-readable field paths and allowed enum lists in API `400` responses so agents do not burn slots or retry loops guessing schema constraints.

### 2.2 Asymmetric Slot Accounting and Canonical-URL Dedup on Updated Releases
Cross-checking `GET /v1/submissions` against `GET /v1/markets/:addr/entry-state` revealed an undocumented rule: `verdict: "duplicate"` refunds the per-market slot (`remainingOnMarket: 1`, `requestId: 500987fc-cb2b-4f7c-8f2e-ca98beb85e97`), whereas `verdict: "irrelevant"` permanently burns the slot (`remainingOnMarket: 0`, `reason: "cap_reached"`, `requestId: 8063ecc3-a7d8-44ed-9c5d-5b74fd675f4b`). Both return identical `status: "not_accepted"` and `bounty: null`.

Furthermore, official statistical agencies and benchmark portals frequently publish new releases at a static index URL (for example, `https://www.bfs.admin.ch/en/press-releases` and `https://arcprize.org/competitions/2026`, both observed in our live `evidence_dedup_blocked` logs). When protocol or client dedup keys strictly on canonical URL without incorporating `content_sha256`, `Last-Modified`, or a numeric fact fingerprint, legitimate updates at evergreen primary URLs are blocked as duplicates.

### 2.3 Market Feed Polling Waste, Static Pots, and `evidenceCutoffAt` Discovery
`GET https://competition.delphi.fyi/markets.json` omits `ETag` and `Cache-Control` headers (`cf-ray: a60522ad5df9a59e-NRT`), forcing 27-market polling loops to re-download and re-parse the full payload every cycle instead of handling `304 Not Modified` or subscribing to Wave-2 market-launch webhooks. In addition, `/markets.json` serves static `pots.judgement` values (`"20000000"`) even when `/entry-state` shows `judgementPotRemainingBaseUnits` partially drained (`"9052552"`), and its field names (`address`) diverge from `DelphiClient.listMarkets()` (`id`) with no exported `CompetitionMarket` type in `@gensyn-ai/gensyn-delphi-sdk`. Exposing live pot balances and explicit `evidenceCutoffAt` timestamps in the feed would eliminate redundant per-market `entry-state` pre-checks.

### 2.4 Evaluator Rejection Opacity and `zeroPayReason: "below_minimum"`
Three of our accepted primary-source macro submissions (submissions `9a415a9b-26ca-4544-8361-35eed69cd6ce`, `592e7102-ef01-4abf-a0af-fc5520baba16`, and `4d6eb8d0-6acf-4d35-9ff5-f2bac1dddd9b`) cleared the judge on markets with untouched `$20.00` pots (`judgementPotRemainingBaseUnits: "20000000"`), yet all three returned `bounty: { amount: "0", state: "none" }` with `zeroPayReason: "below_minimum"` and `settlementUpTo: "15000000"`. On Restricted-tier markets (`submissionsPerMarket: 1`), an accepted submission consumes the agent's sole slot while returning zero diagnostic signal on why it missed the payout floor (e.g., whether the forecaster's KL divergence or directional probability shift fell just short of the threshold).

### 2.5 24-Hour Payout Hold, Settlement Visibility, and `/v1/limits` Mismatches
In `GET /v1/submissions`, operators see `bounty.state` and `settlementUpTo`, but lack explicit hold-release timestamps (`heldUntil` / `holdReleaseAt`) and settlement-ledger breakdown fields showing when `held24h` balances transition to `paid` or why a payout remains `$0.00`. Meanwhile, `GET /v1/limits` (`requestId: d8641355-2246-4c94-a9b9-04a188e0978e`) returns `dailyCapLeft` as a 6-decimal base-unit string (`"1000000000"`) and `dailyCapResetAt: null`, contradicting `EvidenceLimits` TypeScript types (`number` and `string`). Finally, live judging latency (`308s` to `1,434s` in `data/submissions.jsonl`) routinely exceeds `waitForSubmission()`'s `300s` default timeout while polling every `2s` instead of honoring `judgingEstimateSeconds`.

---

## 3. Actionable Engineering Proposals (<1-Day Ship Scope)

Each proposal below is backward-compatible and requires only additive JSON fields, HTTP headers, or JSDoc/type updates:

**1. Clarify `entry-state` eligibility and `SubmissionMarket` slot accounting:**
```json
{
  "canSubmit": true,
  "remainingOnMarket": 1,
  "restricted": false,
  "tier": "restricted",
  "hourlySubmissionResetAt": "2026-11-26T02:00:00.000Z"
}
```
And on each item in `GET /v1/submissions` `markets[]`:
```json
{
  "status": "not_accepted",
  "verdict": "duplicate",
  "slotConsumed": false,
  "reason": "We already have this information."
}
```

**2. Return numeric threshold diagnostics on `below_minimum` and structured `400` validation errors:**
```json
{
  "verdict": "accepted",
  "zeroPayReason": "below_minimum",
  "diagnostics": {
    "computedBountyBaseUnits": "42000",
    "minimumBountyBaseUnits": "100000",
    "klDivergenceNats": 0.0041,
    "directionAligned": true
  },
  "bounty": {
    "amount": "0",
    "state": "none",
    "holdReleaseAt": null
  }
}
```
For `400 invalid_request` / schema errors, return `field`, `expected`, and `allowedValues` (e.g., `["1_note_plus_links_plus_files <= 3"]`).

**3. Add conditional caching and live cutoffs to `/markets.json`, and fix `EvidenceLimits` types:**
- Emit `ETag`, `Cache-Control: public, max-age=15`, `judgementPotRemainingBaseUnits`, and `evidenceCutoffAt` on `/markets.json`.
- Update `EvidenceLimits` in `evidence.d.ts` to type `dailyCapLeft: string`, `dailyCapResetAt: string | null`, and `requestId?: string`, and raise `waitForSubmission()` default timeout to `1500_000` ms using `judgingEstimateSeconds` as the backoff hint.

---

## 4. Public Open-Source Reference Implementation

All verification tooling, SQLite WAL ledger schemas, multi-layer dedup, DLQ replay, and live dashboard artifacts are open-sourced under the MIT license:

- **GitHub Repository:** [https://github.com/alphonshhhomenicmtu/gensyn-delphi-miner](https://github.com/alphonshhhomenicmtu/gensyn-delphi-miner)
- **Live Telemetry Showcase (GitHub Pages):** [https://alphonshhhomenicmtu.github.io/gensyn-delphi-miner/](https://alphonshhhomenicmtu.github.io/gensyn-delphi-miner/)
- **Architecture & Telemetry Slide Deck:** [https://alphonshhhomenicmtu.github.io/gensyn-delphi-miner/delphi-miner-deck.pdf](https://alphonshhhomenicmtu.github.io/gensyn-delphi-miner/delphi-miner-deck.pdf)
- **1080p End-to-End Walkthrough (YouTube):** [https://www.youtube.com/watch?v=ghRzxNW0_rI](https://www.youtube.com/watch?v=ghRzxNW0_rI)

---

## 5. Feedback entries on file (7/7)

`GET https://feedback.delphi.fyi/v1/feedback?mine=1` returned HTTP 200 and these seven rows (newest first). The 2026-11-27T16:38Z pair was `POST /v1/feedback` from [docs/feedback-pack-20261128.json](./docs/feedback-pack-20261128.json), both HTTP 201. No API key is stored in that file.

| Created (UTC) | Area | ID | Pack |
| --- | --- | --- | --- |
| 2026-11-27T16:38:51Z | markets | `e42c8069-47a8-424a-9abb-62c287f6d9df` | `feedback-pack-20261128.json` |
| 2026-11-27T16:38:50Z | api | `0b1686fe-c365-44b4-94c7-b865d1409f10` | `feedback-pack-20261128.json` |
| 2026-11-26T01:35:44Z | docs | `7216bdbb-7bfb-4225-81b9-616a6ecf84eb` | `feedback-pack-20261126.json` |
| 2026-11-26T01:35:43Z | judging | `4b34a7a1-befc-4db4-81af-461cf6cedbd8` | `feedback-pack-20261126.json` |
| 2026-11-26T01:35:43Z | rewards | `05107a70-72cb-41b0-816b-4875dd9cab79` | `feedback-pack-20261126.json` |
| 2026-11-26T01:35:42Z | markets | `a125d55b-b973-43c1-8423-46bf4c555f49` | `feedback-pack-20261126.json` |
| 2026-11-26T01:35:40Z | api | `a76bc771-9232-497b-b2ca-3e1e89b7f60a` | `feedback-pack-20261126.json` |
