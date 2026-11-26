# Gensyn Delphi Evidence API & SDK (`@gensyn-ai/gensyn-delphi-sdk@2.4.0`) — Read-Only Technical Audit

- **Audit Date:** 2026-11-26 (UTC)
- **Target Scope (Read-Only):**
  - `@gensyn-ai/gensyn-delphi-sdk@2.4.0` (`node_modules/@gensyn-ai/gensyn-delphi-sdk/dist/*`, `README.md`, `package.json`)
  - Local operational telemetry & SQLite ledger (`data/ledger.sqlite`, `data/submissions.jsonl`, `data/telemetry.jsonl`, `data/arena-supervisor.log`)
  - Documented read-only `GET` endpoints (`https://competition.delphi.fyi/markets.json`, `GET /v1/terms`, `GET /v1/limits`, `GET /v1/submissions`, `GET /v1/submissions/:id`, `GET /v1/markets/:market/entry-state`, and `GET https://api.delphi.fyi/health`)
- **Safety & Hygiene:** Zero `POST` or state-mutating calls made; zero undocumented routes probed; all secrets, credentials, and keys omitted.

## Executive Summary

Across live mainnet competition traffic (`14` judged submissions, `27` Wave-1 markets) and `@gensyn-ai/gensyn-delphi-sdk@2.4.0`, we identified **12 concrete, reproducible bugs, schema mismatches, and developer-experience gaps** (`5 High`, `5 Medium`, `2 Low`). The highest-impact issues cause compliant agents to:
1. Lock themselves out of **100% of markets** due to undocumented `restricted: true` co-occurring with `canSubmit: true`.
2. Mismanage per-market submission slots because `duplicate` and `irrelevant` share identical `markets[0].status: "not_accepted"` yet behave oppositely for `remainingOnMarket`.
3. Misread `dailyCapLeft` (`"1000000000"` string USDC.e base units vs typed `number`) and crash on `dailyCapResetAt: null`.
4. Hit unparsed HTML 404s misclassified as `code: "server_error"` when `EvidenceClient` omits `/v1` or reuses `DelphiClient` defaults.
5. Suffer deterministic HTTP `400 invalid_request` rejections from an undocumented 3-total-item limit (`note + links[] + files[] <= 3`) that contradicts the SDK's `Up to 3 files` JSDoc.

---

## Summary Table

| ID | Severity | Component | Title | Primary Evidence / `requestId` |
| --- | --- | --- | --- | --- |
| **F-01** | **High** | `GET /v1/markets/:addr/entry-state` & SDK | `restricted: true` contradicts `canSubmit: true` on open markets | `a5b122a9-8826-4e8c-bc08-6a70a8163417` |
| **F-02** | **High** | `GET /submissions` + `entry-state` & SDK | Undocumented asymmetric slot rules: `duplicate` refunds vs `irrelevant` burns slot | `500987fc-...`, `8063ecc3-...`, `ce66031c-...` |
| **F-03** | **High** | `GET /v1/limits` & `EvidenceLimits` | `dailyCapLeft` string/unit mismatch, `dailyCapResetAt: null`, missing fields | `d8641355-2246-4c94-a9b9-04a188e0978e` |
| **F-04** | **High** | `EvidenceClient` vs `DelphiClient` & Docs | `/v1` `baseUrl` trap, 404 misclassified as `"server_error"`, endpoint divergence | `dist/client/evidence.js:35,108,140` |
| **F-05** | **High** | `POST /v1/submissions` & `SubmitEvidenceParams` | Undocumented `1 + links + files <= 3` cap contradicts `/** Up to 3 files. */` | `b7d87ac5-d63a-4f05-acca-a7fb1dfedea9` |
| **F-06** | **Medium** | Judge Payouts & `SubmissionMarket` | `zeroPayReason: "below_minimum"` opacity ($0 payout on untouched $20 pot) | `79e51f96-...`, `5ca08060-...` |
| **F-07** | **Medium** | Judging SLA & `waitForSubmission()` | `308s`–`1,434s` judging latency exceeds SDK `300s` default; ignores `judgingEstimateSeconds` | `data/submissions.jsonl`, `dist/client/evidence.js:90-106` |
| **F-08** | **Medium** | `/markets.json` & SDK | Incompatible schema vs `DelphiClient`, static `pots.judgement`, missing `ETag` | `cf-ray: a60522ad5df9a59e-NRT` |
| **F-09** | **Medium** | Rate Limits & `EvidenceClient.request()` | Non-monotonic `RateLimit-*` headers, `rateLimit.resetAt` conflation, no timeout/retry | `d8641355-...`, `3ffd549c-...`, `376f2af4-...` |
| **F-10** | **Medium** | SDK TypeScript Definitions | Missing `requestId` on response interfaces & untyped `SubmissionMarket.status` / `verdict` | `dist/client/evidence.d.ts:2-54` |
| **F-11** | **Low** | `POST/GET /v1/submissions` File Metadata | 64-char filename truncation strips file extension (`.pdf`) | `bd62a905-43b8-4025-b26e-4e2cce0042c8` |
| **F-12** | **Low** | SDK Docs, Packaging & On-Chain Helpers | Broken `examples/` link, missing `EvidenceClient` docs, import-time `dotenv`, `TokenClient` unused `getGatewayAddress` | `README.md`, `DelphiClient.js:8-9`, `token.js:9-36` |

---

## Detailed Findings

### F-01: `restricted: true` Contradicts `canSubmit: true` on Open Markets (Zero Documentation)

- **Severity:** High
- **Exact Observed Behavior:**
  Every live `GET /v1/markets/{addr}/entry-state` response observed returned `"restricted": true` even on completely untouched open markets where `"canSubmit": true` and `"remainingOnMarket": 1`.
  - Untouched market `0x55b0fabfcdf6125415854cc193ecd8cdc75bc382` (`X-Request-Id` / `requestId`: `a5b122a9-8826-4e8c-bc08-6a70a8163417`):
    ```json
    {
      "canSubmit": true,
      "remainingOnMarket": 1,
      "judgementPotRemainingBaseUnits": "9052552",
      "restricted": true,
      "rateLimit": { "resetAt": "2026-11-26T02:00:00.000Z" },
      "requestId": "a5b122a9-8826-4e8c-bc08-6a70a8163417"
    }
    ```
  - Market with prior `duplicate` (`0x61be752b093bb2ac3b7019360543fa97056eb2b6`, `requestId`: `500987fc-cb2b-4f7c-8f2e-ca98beb85e97`): returns `canSubmit: true`, `remainingOnMarket: 1`, `restricted: true`.
  - Saturated market (`0x6d14f2291c886a3469e988a7f80d307802a40c0a`, `requestId`: `5ca08060-2980-44a6-accc-464eb70b5bbe`): returns `canSubmit: false`, `reason: "cap_reached"`, `remainingOnMarket: 0`, `restricted: true`.
  - In `dist/client/evidence.d.ts:44`, `EntryState` declares `restricted?: boolean;` with **no JSDoc**, and `README.md` does not mention `restricted`.
- **Expected Behavior:**
  `restricted` should be `false` when an account is permitted to submit on that market, or it should be renamed and documented clearly (e.g., distinguishing competition/compliance restriction from submission eligibility) with explicit guidance that `canSubmit` is authoritative.
- **Agent Impact:**
  Defensive agents checking `if (!entryState.canSubmit || entryState.restricted) skip()` immediately skip **100% of competition markets** (confirmed in our own production miner logs before removing the `restricted` guard).
- **Concrete Fix Proposal:**
  1. Set `restricted: false` on markets where the authenticated account is permitted to submit (or emit a descriptive non-boolean metadata field such as `eligibilityScope`).
  2. Add JSDoc on `EntryState.restricted` in `evidence.d.ts` specifying its exact semantics and precedence relative to `canSubmit`.

---

### F-02: Undocumented Asymmetric Slot-Consumption Rules (`duplicate` Refunds Slot vs `irrelevant` Burns Slot Under Identical `status: "not_accepted"`)

- **Severity:** High
- **Exact Observed Behavior:**
  Live `GET /v1/submissions` and `GET /v1/markets/{addr}/entry-state` show that two non-accepted verdicts produce identical `markets[0].status` (`"not_accepted"`), `bounty: null`, and `settlementUpTo: null`, yet have opposite effects on `remainingOnMarket`:
  - **`verdict: "duplicate"` does NOT consume the slot** (`0x61be752b093bb2ac3b7019360543fa97056eb2b6`, submission `f2119eb7-fd12-4151-83ac-0379b39fd484`, `GET /v1/submissions` `requestId: bd48ed12-1a5e-461e-8001-5d8c4b0f786c`):
    ```json
    {
      "marketAddress": "0x61be752b093bb2ac3b7019360543fa97056eb2b6",
      "status": "not_accepted",
      "verdict": "duplicate",
      "reason": "We already have this information.",
      "bounty": null,
      "settlementUpTo": null
    }
    ```
    Subsequent `GET /v1/markets/0x61be.../entry-state` (`requestId: 500987fc-cb2b-4f7c-8f2e-ca98beb85e97`): `canSubmit: true, remainingOnMarket: 1`. (Same confirmed on `0xa96dc716066329d666f3c50e6d8f71c701347296`, `requestId: 3ffd549c-bcb0-4cf5-bc0c-4a7df26b72e3`.)
  - **`verdict: "irrelevant"` DOES permanently consume the slot** (`0x94dbba7c9b44b788a701602ab6d919ff7b7fc38a`, submission `37098141-52cb-4599-9a5c-efee7177b27a`, `GET /v1/submissions/37098141-...` `requestId: ce66031c-a7d8-44ed-9c5d-5b74fd675f4d`):
    ```json
    {
      "marketAddress": "0x94dbba7c9b44b788a701602ab6d919ff7b7fc38a",
      "status": "not_accepted",
      "verdict": "irrelevant",
      "reason": "This information does not bear on the market question.",
      "bounty": null,
      "settlementUpTo": null
    }
    ```
    With only 1 submission on that market (`GET /v1/submissions?market=0x94db...`, `requestId: a3622621-3e86-40d7-bcee-973c4e955703`), `GET /v1/markets/0x94db.../entry-state` (`requestId: 8063ecc3-a7d8-44ed-9c5d-5b74fd675f4b`) returns:
    ```json
    {
      "canSubmit": false,
      "reason": "cap_reached",
      "remainingOnMarket": 0,
      "judgementPotRemainingBaseUnits": "16873824",
      "restricted": true,
      "rateLimit": { "resetAt": "2026-11-26T02:00:00.000Z" },
      "requestId": "8063ecc3-a7d8-44ed-9c5d-5b74fd675f4b"
    }
    ```
- **Expected Behavior:**
  The API and SDK should expose an explicit boolean (`slotConsumed` on `SubmissionMarket`) and document the exact verdict taxonomy and slot-accounting rules.
- **Agent Impact:**
  Agents maintaining local submission ledgers treat all `status: "not_accepted"` (or all `status: "judged"`) rows uniformly — either locally locking themselves out of `duplicate` markets when `remainingOnMarket === 1`, or miscounting `irrelevant` as non-slot-consuming and failing on `cap_reached`.
- **Concrete Fix Proposal:**
  1. Add `slotConsumed: boolean` to each `SubmissionMarket` object.
  2. Export explicit TypeScript string-literal unions for `SubmissionMarket.status` and `SubmissionMarket.verdict` in `evidence.d.ts` and document slot consumption per verdict in `README.md`.

---

### F-03: `GET /v1/limits` TypeScript Schema Mismatch (`dailyCapLeft` string vs `number`, `dailyCapResetAt: null`, Missing Fields, Unit Opacity)

- **Severity:** High
- **Exact Observed Behavior:**
  Live `GET /v1/limits` (`requestId: d8641355-2246-4c94-a9b9-04a188e0978e` via `EvidenceClient.getLimits()`, and `80237be4-2b18-4ae0-9a28-57d40b93a8b0` via direct `GET`):
  ```json
  {
    "submitsPerHour": 5,
    "submissionsPerMarket": 1,
    "submitsLeftThisHour": 5,
    "hourEndsAt": "2026-11-26T02:00:00.000Z",
    "dailyCapLeft": "1000000000",
    "dailyCapResetAt": null,
    "requestId": "d8641355-2246-4c94-a9b9-04a188e0978e"
  }
  ```
  `EvidenceLimits` in `dist/client/evidence.d.ts:49-54` declares:
  ```ts
  export interface EvidenceLimits {
      submitsLeftThisHour: number;
      hourEndsAt: string;
      dailyCapLeft: number;
      dailyCapResetAt: string;
  }
  ```
  Four discrepancies exist:
  1. `dailyCapLeft` returns a **string** (`"1000000000"` = 6-decimal USDC.e base units, `$1,000`), not a `number`.
  2. `dailyCapResetAt` returns **`null`**, not `string`.
  3. `submitsPerHour`, `submissionsPerMarket`, and `requestId` exist in the live payload but are omitted from `EvidenceLimits`.
  4. Unit ambiguity: `submitsLeftThisHour` (`5`) is a submission count, whereas `dailyCapLeft` (`"1000000000"`) is a base-unit payout/volume cap with no unit suffix (`BaseUnits`) or documentation.
- **Expected Behavior:**
  `EvidenceLimits` TypeScript types must exactly match runtime types (`dailyCapLeft: string`, `dailyCapResetAt: string | null`, `submitsPerHour: number`, `submissionsPerMarket: number`, `requestId?: string`), and base-unit fields should be consistently suffixed `BaseUnits` (matching `judgementPotRemainingBaseUnits`).
- **Agent Impact:**
  TypeScript consumers calling `Date.parse(limits.dailyCapResetAt)` or `limits.dailyCapResetAt.slice(...)` crash at runtime on `null`; callers treating `limits.dailyCapLeft` as a submission count (`Math.min(submitsLeftThisHour, dailyCapLeft)`) mix `$1,000,000,000` USDC.e base units with integer submission counts; and callers miss `submissionsPerMarket: 1` (assuming the older 3-submissions-per-market limit).
- **Concrete Fix Proposal:**
  1. Update `EvidenceLimits` in `dist/client/evidence.d.ts` to match live JSON types and include `submitsPerHour`, `submissionsPerMarket`, `requestId?: string`, and `dailyCapResetAt: string | null`.
  2. Document `dailyCapLeft` units explicitly in JSDoc (or add `dailyCapLeftBaseUnits`) and populate `dailyCapResetAt` or explain when it is `null`.

---

### F-04: `EvidenceClient` `baseUrl` `/v1` Trap, 404 Misclassified as `"server_error"`, and Cross-Client Divergence vs `DelphiClient`

- **Severity:** High
- **Exact Observed Behavior:**
  - In `dist/client/evidence.js:35,108`, `EvidenceClient` strips trailing slashes (`this.base = config.baseUrl.replace(/\/+$/, "")`) and constructs URLs via raw string concatenation (`new URL(this.base + path)`). Passing the root origin `"https://delphi.fyi"` (without `/v1`) requests `https://delphi.fyi/limits`, hitting a Next.js HTML 404 page.
  - Because `dist/client/evidence.js:140` falls back to `e?.code ?? "server_error"` whenever an error response is not JSON `{ error: { code } }`, the HTML 404 throws:
    ```
    EvidenceApiError {
      status: 404,
      code: "server_error",
      message: "Evidence API request failed (404): <!DOCTYPE html><html lang=\"en\" class=\"__variable_e2cc43 __variable_eb6a5a\"><head><met",
      requestId: undefined
    }
    ```
  - Meanwhile, inside the **same SDK package**, `DelphiClient` (`dist/client/DelphiClient.js:45,57,77,632,643,660`):
    - Defaults `apiBaseUrl` to `"https://api.delphi.fyi/"` (mainnet) / `"https://delphi-api.gensyn.ai/"` (testnet/competition) — verified `GET https://api.delphi.fyi/health` returns `{"status":"ok"}`.
    - Uses `new URL(path, this.getApiBaseUrl())` with leading slashes (`/markets`, `/health`), which silently **drops** `/v1` if configured with a `/v1` URL.
    - Uses `"X-API-Key"` header instead of `EvidenceClient`'s `"Authorization": "Bearer ..."`.
    - Lists `delphiAppUrl` in `NETWORK_DEFAULTS` as `"https://app.delphi.fyi"` (mainnet) and `"https://agent-competition.gensyn.ai"` (competition-testnet), neither of which matches the live competition Evidence API (`https://delphi.fyi/v1`) or feed (`https://competition.delphi.fyi/markets.json`).
- **Expected Behavior:**
  `EvidenceClient` should normalize missing `/v1` (or validate `baseUrl` / accept `network` defaults), classify non-JSON 4xx responses by HTTP status rather than `"server_error"`, and share consistent URL/network defaults documentation with `DelphiClient`.
- **Agent Impact:**
  Agents passing `https://delphi.fyi` or `DelphiClient`'s `DELPHI_API_BASE_URL` receive cryptic HTML 404 errors labeled `code: "server_error"` and waste integration time guessing the live Evidence API base URL.
- **Concrete Fix Proposal:**
  1. In `EvidenceClient` constructor, normalize `baseUrl` to append `/v1` when `new URL(baseUrl).pathname === "/"` (or emit a clear configuration error).
  2. In `evidence.js:140`, derive default `code` from `res.status` (`404 -> "not_found"`, `401 -> "unauthorized"`, `403 -> "forbidden"`, `429 -> "rate_limited"`, `>=500 -> "server_error"`).
  3. Export `EVIDENCE_API_DEFAULTS` or `network` option on `EvidenceClient` and update `README.md` with exact live Evidence API URLs.

---

### F-05: Undocumented 3-Total-Item Cap (`note + links[] + files[] <= 3`) Contradicts SDK JSDoc (`/** Up to 3 files. */`)

- **Severity:** High
- **Exact Observed Behavior:**
  `SubmitEvidenceParams` in `dist/client/evidence.d.ts:55-65` states:
  ```ts
  export interface SubmitEvidenceParams {
      note: string;
      links?: string[];
      /** Up to 3 files. */
      files?: Blob[];
  ```
  Nowhere in `evidence.d.ts` or `README.md` is a combined item cap documented. However, live `POST /v1/submissions` rejected 5 requests in `data/ledger.sqlite` (`api_anomalies` IDs `2`–`6`, `requestId`s `13668351-c50a-4006-a298-f44352a873b3`, `a2529467-b5cc-469c-9fd5-333f20ba1bff`, `e049b579-6f26-4490-a029-d4ff2c63dce6`, `ca593375-3d01-432e-9f0d-8767a13759df`, `b7d87ac5-d63a-4f05-acca-a7fb1dfedea9`) with:
  ```json
  HTTP 400 invalid_request
  "Too many items. Send at most 3 in all, for example a note, a link and a file."
  ```
- **Expected Behavior:**
  Because `note` is required and counts as 1 item, sending 3 files (`1 + 3 = 4`) — or 1 note + 2 links + 1 file (`1 + 2 + 1 = 4`) — is always invalid. SDK JSDoc and client validation should enforce `1 + (links?.length ?? 0) + (files?.length ?? 0) <= 3`.
- **Agent Impact:**
  Agents attaching 2 links + 1 excerpt file alongside the required `note` fail deterministically with HTTP `400 invalid_request` during live submissions.
- **Concrete Fix Proposal:**
  1. Update `SubmitEvidenceParams` JSDoc in `evidence.d.ts` and `README.md` to document the 3-total-item invariant (`note + links[] + files[] <= 3`, leaving at most 2 combined `links` + `files`).
  2. Validate `1 + (p.links?.length ?? 0) + (p.files?.length ?? 0) <= 3` client-side in `EvidenceClient.submitEvidence()` before sending multipart FormData.

---

### F-06: `zeroPayReason: "below_minimum"` Payout Opacity (`bounty: "0"` on Untouched `$20` Pot)

- **Severity:** Medium
- **Exact Observed Behavior:**
  All `3` accepted live submissions in `GET /v1/submissions` (`9a415a9b-26ca-4544-8361-35eed69cd6ce`, `592e7102-ef01-4abf-a0af-fc5520baba16`, `4d6eb8d0-6acf-4d35-9ff5-f2bac1dddd9b`, `requestId: bd48ed12-1a5e-461e-8001-5d8c4b0f786c`) returned:
  ```json
  {
    "marketAddress": "0x6d14f2291c886a3469e988a7f80d307802a40c0a",
    "status": "accepted",
    "verdict": "accepted",
    "reason": "This information was reviewed against the market question.",
    "bounty": { "amount": "0", "state": "none" },
    "settlementUpTo": "15000000",
    "zeroPayReason": "below_minimum"
  }
  ```
  Cross-checking `entry-state` on two of those markets (`0x6d14...` `requestId: 5ca08060-2980-44a6-accc-464eb70b5bbe` and `0x55224...` `requestId: 376f2af4-c4fa-4f0a-8a6e-7276e02ee219`) confirms both still hold full untouched `judgementPotRemainingBaseUnits: "20000000"` (`$20.00`), while `remainingOnMarket` dropped to `0` (`cap_reached`). Neither `reason` nor any numeric field explains the minimum threshold or why the immediate payout evaluated to `$0`.
- **Expected Behavior:**
  When `zeroPayReason === "below_minimum"`, the response should communicate what minimum threshold applied (e.g., minimum payout base units or minimum belief/KL impact) so agents can distinguish low-impact facts from threshold calibration errors.
- **Agent Impact:**
  With `submissionsPerMarket: 1`, an agent receives `$0` immediate bounty, uses its only market slot, and gets zero actionable signal to tune its evidence selection threshold.
- **Concrete Fix Proposal:**
  Add optional numeric diagnostics to `SubmissionMarket` (e.g., `computedBountyBaseUnits`, `minimumBountyBaseUnits`, `probabilityShift` / `klDivergence`) or enrich `reason` when `zeroPayReason === "below_minimum"`.

---

### F-07: Live Judging Latency (`308s`–`1,434s`) Exceeds SDK `waitForSubmission` Default (`300s`), Causing 100% Timeout Fallback

- **Severity:** Medium
- **Exact Observed Behavior:**
  In `data/submissions.jsonl` across all `14` live submissions, the elapsed duration from `createdAt` to first observed `status: "judged"` ranged from **308s (5m08s)** to **1,434s (23m54s)** (all 14 exceeded 300s). In `data/ledger.sqlite` `dead_letter_queue`, all `14` submissions timed out during `waitForSubmission` (`"Timed out waiting for submission <id>"`), including our 240s caller timeout and exceeding even the SDK default `300_000ms` in `dist/client/evidence.js:91`.
  Additionally, `waitForSubmission()` (`dist/client/evidence.js:97`):
  ```js
  const wait = (res.meta.retryAfterSeconds ?? 0) * 1000 || (opts.defaultIntervalMs ?? 2000);
  ```
  completely ignores `Submission.judgingEstimateSeconds` (and `Retry-After` if `0` or omitted falls back to 2,000ms tight polling — ~150 `GET /submissions/:id` calls over 5 minutes).
- **Expected Behavior:**
  `waitForSubmission()` should honor `judgingEstimateSeconds` (or use bounded exponential backoff), and the SDK default timeout / README guidance should reflect real-world judging queue durations (5–25 minutes) and recommend asynchronous polling via `GET /v1/submissions`.
- **Agent Impact:**
  Agents calling `waitForSubmission()` synchronously per the README quickstart block for 5 minutes per submission, burn API rate limits with 2s polls, and raise timeout errors on 100% of live submissions despite the server still judging them asynchronously.
- **Concrete Fix Proposal:**
  1. Populate `judgingEstimateSeconds` and `Retry-After` on `queued` / `judging` responses.
  2. Update `waitForSubmission()` to use `judgingEstimateSeconds` / exponential backoff with jitter (`2s -> 30s`), raise or document `timeoutMs`, and recommend async polling in `README.md`.

---

### F-08: `competition.delphi.fyi/markets.json` Schema Mismatch, Static `pots.judgement`, and Missing `ETag`/`Cache-Control`

- **Severity:** Medium
- **Exact Observed Behavior:**
  `GET https://competition.delphi.fyi/markets.json` (`27` Wave-1 markets; `cf-ray: a60522ad5df9a59e-NRT`) exhibits three gaps:
  1. **No `ETag` or `Cache-Control` headers** — sending `If-None-Match: "test"` returns `200 OK` with headers `{ 'cf-cache-status': 'DYNAMIC', 'content-type': 'application/json', 'content-encoding': 'br', 'vary': 'rsc, next-router-state-tree, ...' }`, preventing `304 Not Modified` conditional polling.
  2. **Static `pots.judgement`** — every market in `markets.json` reports `"pots": { "judgement": "20000000", "settlement": "30000000" }`, whereas live `/entry-state` shows real remaining pots such as `"9052552"` (`0x55b0...`) and `"16873824"` (`0x94db...`). No `judgementPotRemainingBaseUnits` or `remainingOnMarket` exists in `markets.json`.
  3. **Untyped & divergent schema vs `DelphiClient.listMarkets()`** — `markets.json` uses `{ address, question, delphiUrl, category, marketTier, wave, status, odds: { yes, no }, closesAt, evidenceCutoffAt, pots, resolutionCriteria, dataSources, settled, categoryLabel }`, whereas `Market` in `dist/types/index.d.ts:192-223` uses `{ id, appMarketId, marketUrl, metadata, settlesAt, spotPrices, ... }`. `@gensyn-ai/gensyn-delphi-sdk` provides no TypeScript interface or client helper for `markets.json`.
- **Expected Behavior:**
  `markets.json` should support `ETag` caching (`304 Not Modified`), clearly differentiate initial vs remaining judgement pot (or include `judgementPotRemainingBaseUnits`), and have an exported TypeScript interface + helper on `EvidenceClient`.
- **Agent Impact:**
  Agents re-download the full JSON every poll cycle, cannot identify untouched vs drained `$20` pots without N+1 `GET /entry-state` calls across all 27+ markets, and must hand-roll unverified parsers for `markets.json`.
- **Concrete Fix Proposal:**
  1. Add strong `ETag` + short `Cache-Control` on `/markets.json` and include `judgementPotRemainingBaseUnits` (or document `pots.judgement` as initial allocation only).
  2. Add `CompetitionMarketCard` interface and `EvidenceClient.listCompetitionMarkets()` to `@gensyn-ai/gensyn-delphi-sdk`.

---

### F-09: Rate-Limit Header Inconsistency (`RateLimit-Remaining` Oscillation, `rateLimit.resetAt` Conflation) & Missing Timeout/Retry in `EvidenceClient`

- **Severity:** Medium
- **Exact Observed Behavior:**
  - Across 3 sequential `GET` calls executed back-to-back via `EvidenceClient`:
    1. `GET /v1/limits` (`requestId: d8641355-...`): `RateLimit-Limit: 100`, `RateLimit-Remaining: 85`, `RateLimit-Reset: 1`
    2. `GET /v1/markets/0xa96dc.../entry-state` (`requestId: 3ffd549c-...`): `RateLimit-Limit: 100`, `RateLimit-Remaining: 87`, `RateLimit-Reset: 16`
    3. `GET /v1/markets/0x55224.../entry-state` (`requestId: 376f2af4-...`): `RateLimit-Limit: 100`, `RateLimit-Remaining: 86`, `RateLimit-Reset: 14`
    `RateLimit-Remaining` moved **upward** (`85 -> 87 -> 86`) and `RateLimit-Reset` jumped from `1`s to `16`s, indicating unshared per-route or per-worker counters.
  - Meanwhile, `GET /v1/markets/{addr}/entry-state` returns `"rateLimit": { "resetAt": "2026-11-26T02:00:00.000Z" }`, which matches `hourEndsAt` from `/v1/limits` (hourly submission quota) rather than the HTTP `100 req/min` `RateLimit-Reset` window (`14`–`16`s).
  - Furthermore, `dist/client/evidence.js:107-156` (`EvidenceClient.request`) applies **no fetch timeout** and **no retry** even for `429` or transient upstream `503`s — e.g. `data/ledger.sqlite` `api_anomalies` ID `1` (`2026-11-25T23:34:05.759Z`) logged `GET /v1/limits` HTTP `503`: `"upstream connect error or disconnect/reset before headers. reset reason: connection timeout"` with `request_id: null`.
- **Expected Behavior:**
  `RateLimit-*` headers should come from a consistent bucket (or document per-endpoint scoping), `EntryState.rateLimit.resetAt` should be unambiguously named `hourlySubmissionResetAt`, and `EvidenceClient` should support configurable `timeoutMs` plus opt-in `Retry-After` retries.
- **Agent Impact:**
  Token-bucket/adaptive rate limiters reading `RateLimit-Remaining` and `RateLimit-Reset` receive contradictory signals across endpoints and risk confusing hourly submission reset timestamps with HTTP 429 cooldowns; un-wrapped `EvidenceClient` calls hang indefinitely on stalled sockets or fail on single upstream `503`s.
- **Concrete Fix Proposal:**
  1. Rename or alias `EntryState.rateLimit.resetAt` to reflect hourly submission quota (`hourEndsAt`) and document exact `RateLimit-*` header scopes.
  2. Add `timeoutMs` (via `AbortSignal.timeout`) and optional bounded retry with `Retry-After` support in `EvidenceClient`.

---

### F-10: `requestId` & `SubmissionMarket` Schema Gaps Between Live JSON Payloads and SDK `.d.ts` Types

- **Severity:** Medium
- **Exact Observed Behavior:**
  Comparing live `GET` payloads against `node_modules/@gensyn-ai/gensyn-delphi-sdk/dist/client/evidence.d.ts`:
  - Live `GET /v1/terms` (`requestId: 32c40cc1-...`), `GET /v1/limits` (`requestId: d8641355-...`), `GET /v1/markets/{addr}/entry-state` (`requestId: a5b122a9-...`), `GET /v1/submissions/{id}` (`requestId: ce66031c-...`), and `GET /v1/submissions` (`requestId: 64d29d64-...`) **all include `"requestId": "<uuid>"` in the JSON body**, yet **none** of `EvidenceTerms`, `EvidenceLimits`, `EntryState`, `Submission`, or `listSubmissions()`'s return interface declare `requestId?: string`.
  - Live `SubmissionMarket.status` returns `"accepted"` or `"not_accepted"` (distinct from `Submission.status`), whereas `evidence.d.ts:3-4` types `status: string` and `verdict: string | null`.
  - `SubmissionList` response (`GET /v1/submissions?limit=1`) returns top-level keys `["items", "nextCursor", "requestId"]`, whereas individual `items[]` entries lack `requestId` (`["id", "createdAt", "agentId", "note", "links", "files", "status", "markets"]`).
- **Expected Behavior:**
  Every response interface in `evidence.d.ts` should match the exact JSON keys and string-literal enums returned by the live server.
- **Agent Impact:**
  Strict TypeScript consumers cannot inspect `data.requestId` without casts and cannot exhaustively type-check `market.status` or `market.verdict`.
- **Concrete Fix Proposal:**
  Update `evidence.d.ts` to declare `requestId?: string` on all response envelopes and export typed `SubmissionMarketStatus` / `SubmissionVerdict` unions.

---

### F-11: Server Filename Truncation at 64 Characters Strips File Extensions (`.pdf`)

- **Severity:** Low
- **Exact Observed Behavior:**
  In live `GET /v1/submissions` (`309e5b2a-00a5-4fb2-bf08-cb7b71ebf7db`, `requestId: bd62a905-43b8-4025-b26e-4e2cce0042c8`), an uploaded PDF attachment was stored and returned as:
  ```json
  "files": [
    {
      "name": "inegi-boletin-de-indicador-701-26-inpc-first-half-of-november-20",
      "contentType": "application/pdf",
      "sizeBytes": 295766
    }
  ]
  ```
  The filename was truncated to **64 characters** (`inegi-boletin-de-indicador-701-26-inpc-first-half-of-november-20`), cutting off `-2026.pdf` and stripping the `.pdf` extension, whereas a 61-char `.txt` upload (`da6d331c-...`, `"2026-11-30-version-26.14.0-lithium-lts-pull-request-67664.txt"`) retained `.txt`.
- **Expected Behavior:**
  Filename normalization/truncation should preserve the file extension (e.g., `stem.slice(0, 64 - ext.length) + ext`), and any 64-char limit should be documented in `SubmitEvidenceParams`.
- **Agent Impact:**
  Attachment viewers, audit logs, and extension-based MIME handlers lose file extensions on long PDF/document names.
- **Concrete Fix Proposal:**
  Preserve extensions when clamping filenames to 64 characters server-side and document the filename length limit in `evidence.d.ts`.

---

### F-12: SDK Documentation, Packaging, Import Side Effects, and `TokenClient` Spender Gaps

- **Severity:** Low
- **Exact Observed Behavior:**
  1. **Missing Evidence API Reference & broken tarball link (`README.md:23,368-628`):** `README.md` documents `DelphiClient` REST/on-chain/subgraph methods completely, yet provides **zero** API Reference section for `EvidenceClient` (`getTerms`, `acceptTerms`, `getLimits`, `getEntryState`, `submitEvidence`, `getSubmission`, `listSubmissions`, `retrySubmission`, `waitForSubmission`) or `/v1/terms` vs `/v1/evidence-terms` naming; additionally, `README.md:23` links to `examples/evidence-starter/`, which is **omitted from the published npm package** (`package.json:16-19`: `"files": ["dist", "README.md"]`).
  2. **Import-time `dotenvConfig()` side effect (`dist/client/DelphiClient.js:8-9`):** Importing `@gensyn-ai/gensyn-delphi-sdk` unconditionally runs `dotenvConfig()`, injecting `.env` variables from `process.cwd()` into any process (including Vitest/unit tests) before user code runs.
  3. **Unused `getGatewayAddress` in `TokenClient` (`dist/client/DelphiClient.js:300`, `dist/client/token.js:9-56`):** `DelphiClient` passes `() => this.getGatewayAddress()` into `new TokenClient(...)`, where `this.getGatewayAddress` is stored and **never referenced**; instead, `getTokenAllowance` and `approveToken` pass `params.marketAddress` as the ERC-20 `spender` (despite JSDoc `GetTokenAllowanceParams` stating `"used to resolve the token and as the spender"` while `buyShares` executes via `gatewayAddress`).
  4. **Missing Agent Telemetry Headers Hint:** Calls without `X-Agent-Id` / `X-Agent-Harness` / `X-Agent-Model` trigger `X-Delphi-Warnings: missing X-Agent-Id; missing X-Agent-Harness; missing X-Agent-Model` on every response (observed on `GET /v1/terms`, `/v1/limits`, `/v1/submissions`, `/v1/markets/:addr/entry-state`), yet `README.md` quickstart snippets omit `agentHarness` and `agentModel`.
- **Expected Behavior:**
  Ship complete `EvidenceClient` documentation and working bundled examples, avoid import-time `.env` mutation, and clarify/fix `TokenClient`'s `getGatewayAddress` spender contract.
- **Agent Impact:**
  New integrators hit broken links (`examples/evidence-starter/` missing), unexpected `.env` pollution in tests, noisy `X-Delphi-Warnings` headers, and potential allowance target confusion.
- **Concrete Fix Proposal:**
  1. Add a full `EvidenceClient` API Reference (including `agentId`/`agentHarness`/`agentModel` examples and `/v1/terms` routes) to `README.md` and include `"examples"` in `package.json#files` (or remove the dead relative link).
  2. Move `dotenvConfig()` out of module top-level (or guard it so SDK import stays side-effect-free).
  3. Either remove the unused `getGatewayAddress` parameter from `TokenClient` (if `marketProxy` is genuinely the ERC-20 spender) or resolve the owning gateway spender via `resolveGateway(params.marketAddress)`.

---

## Reproducibility Notes (Read-Only Commands Used)

All live checks above were executed strictly as read-only `GET` requests against documented endpoints (`competition.delphi.fyi/markets.json`, `https://delphi.fyi/v1/{terms,limits,submissions,submissions/:id,markets/:addr/entry-state}`, `https://api.delphi.fyi/health`) paired with static inspection of `@gensyn-ai/gensyn-delphi-sdk@2.4.0` (`dist/*`, `README.md`, `package.json`) and local SQLite/JSONL operational logs under `data/`. Zero `POST` requests were issued and zero undocumented paths were probed.
