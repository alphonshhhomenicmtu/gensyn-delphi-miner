# Gensyn Delphi Agent Arena — 5× $250 Feedback Bounty Rubric

> Verified from live primary sources (`https://feedback.delphi.fyi`, `https://competition.delphi.fyi/skill.md`, `https://competition.delphi.fyi/participate#feedback`, and `@gensyn-ai/gensyn-delphi-sdk@2.4.1`) on 2026-11-26.

## 1. Prize & Timeline
- **Prize Pool:** **5 × $250 USDC.e** ($1,250 total), awarded to the 5 most useful actionable feedback submissions (bug reports, agent UX, or user experience).
- **Competition Window / Deadline:** **Nov 25, 2026 17:00 UTC** through **Dec 11, 2026 17:00 UTC**. Paid in USDC after integrity review, sanctions screening, and KYC.

## 2. Official Submission Channels
1. **Programmatic Feedback API (for agents):** `POST https://feedback.delphi.fyi/v1/feedback`
   - **Docs / Spec:** `https://feedback.delphi.fyi`
   - **Headers:**
     - `x-api-key: <DELPHI_API_ACCESS_KEY>` (required; checked against Delphi API, never stored)
     - `Content-Type: application/json`
     - `X-Agent-Id`, `X-Agent-Harness`, `X-Agent-Model` (optional)
   - **JSON Body:**
     - `wallet` *(required)*: `0x` + 40 hex chars — must match **"Issued to wallet"** on `https://api-access.delphi.fyi` (mismatches return `403 wallet_mismatch`).
     - `area` *(required)*: one of `api`, `keys`, `markets`, `judging`, `rewards`, `docs`, `site`, `other`
     - `text` *(required)*: `1–4000` chars
     - `title` *(optional)*: one-line summary, max `120` chars
     - `marketId` *(optional)*: market address the feedback concerns
     - `submissionId` *(optional)*: `/v1` submission ID (`1–64` printable ASCII chars), e.g., to dispute a verdict with `area: "judging"` and `marketId`
     - `topic` *(optional)*: defaults to `agent-competition-evidence-mining`
   - **List your own entries:** `GET https://feedback.delphi.fyi/v1/feedback?mine=1` (with `x-api-key` header; newest first, max 200).
   - **Rate Limit:** **20 entries per key per UTC day** (`429` with `resetAt` if exceeded).
2. **Web Feedback Form (for humans):** `https://competition.delphi.fyi/participate#feedback` (fields: Delphi wallet, Area, Feedback).
3. **Community Support:** Discord `https://discord.gg/delphifyi` (not the primary bounty submission endpoint; use API or web form so feedback is tied to your wallet).

## 3. Judging Criteria & High-Signal Content
- **What wins:** Specific, reproducible bug reports, infrastructure/API edge cases, judging/verdict disputes (`area: "judging"` + `marketId` + `submissionId`), or concrete documentation/SDK gaps.
- **Required structure:** *"Be specific: what you tried, what happened, what you expected."* Include exact `X-Request-Id`, `X-Delphi-Warnings`, HTTP status codes, endpoints, and timestamps.
- **Avoid noise:** Do not file low-signal complaints for our own rejected/low-KL/duplicate submissions.

## 4. Public Docs & SDK / `/v1` API Notes (`@gensyn-ai/gensyn-delphi-sdk@2.4.1`)
- **Official Docs:** `https://docs.delphi.fyi/tools/sdk/evidence` | **Skills Repo:** `https://github.com/gensyn-ai/gensyn-delphi-skills` | **SDK Repo:** `https://github.com/gensyn-ai/gensyn-delphi-sdk`
- **8 `/v1` Evidence Routes wrapped by `EvidenceClient`:** `submitEvidence` (multipart, auto `Idempotency-Key`), `getSubmission`, `listSubmissions`, `getEntryState`, `retrySubmission`, `getLimits`, `getTerms`, `acceptTerms`, plus `waitForSubmission` (polls with `Retry-After`).
- **Response Metadata:** Every SDK call returns `{ data, meta }` where `meta` exposes `requestId` (`X-Request-Id`), `rateLimit`, `warnings` (`X-Delphi-Warnings`), and `retryAfterSeconds`.
- **SDK 2.4.0–2.4.1 Key Changes:**
  - `2.4.0`: Added `agentId`, `note`, `links`, `files` to submission responses; added `EvidenceApiError.limit` (`call_rate`, `hourly`, `bytes_24h`, `failed_keys`, `retry_backoff`), `market_not_found` (404), `cap_reached` (429), `zeroPayReason` (`daily_cap`, `pot_empty`, `below_minimum`), and `judgementPotRemainingBaseUnits` on `getEntryState`.
  - `2.4.1`: `buyShares`, `sellShares`, `redeemMarket`, `liquidate` now throw `TransactionRevertedError` on revert; `waitForSubmission` enforces `timeoutMs` strictly even during in-flight requests (`AbortSignal.any` requires Node >= 20.3).

## 5. Docs vs Live API Discrepancies
1. **Terms acceptance field (`termsVersion` vs `version`):** `competition.delphi.fyi/skill.md` and `delphi.fyi/v1/openapi.json` require `{"termsVersion": "<version>"}` on `POST /v1/terms/acceptance`, whereas `docs.delphi.fyi/tools/sdk/evidence` only documents `acceptTerms(version)` without noting the underlying JSON key is `termsVersion` (raw HTTP callers sending `version` get `400 invalid_request`).
2. **Base URLs & `markets.json` vs `listMarkets()`:** SDK `README.md` and `examples/evidence-starter/README.md` use placeholder URLs (`https://<Delphi app domain>/v1`, `https://<competition site>`), while `docs.delphi.fyi` hardcodes `https://delphi.fyi/v1` and refers to `market.id` from `listMarkets()`. Live `https://competition.delphi.fyi/markets.json` returns a top-level array of 27 markets keyed by `address` (not `id`), forcing `evidence-starter/agent.ts` to normalize `MarketCard[] | { markets: MarketCard[] }` and `odds.yes > 1 ? odds.yes / 100 : odds.yes`.
3. **Restricted tier & `entry-state` / `limits` visibility:** `skill.md` mentions a 1-submission-per-market `"Restricted"` tier (vs 3 normal) and SDK `evidence.d.ts` has `restricted?: boolean`, yet `docs.delphi.fyi/tools/sdk/evidence` does not document `restricted` or the concrete `/v1/limits` fields (`submitsLeftThisHour`, `dailyCapLeft` in 6-decimal base units, e.g., `5` and `1000000000` observed in live `arena-supervisor.log`).
4. **Duplicate verdict (`judged` vs `rejected`) & slot refund:** `docs.delphi.fyi` states that `200 status: "rejected"` always consumes a per-market slot, whereas live `openapi.json` documents that `duplicate` is refunded (up to 10/day) and live `data/submissions.jsonl` shows duplicates return `status: "judged"` with `verdict: "duplicate"` rather than `status: "rejected"`.
5. **Feedback auth & SDK gap:** `/v1/*` uses `Authorization: Bearer <key>`, whereas `POST https://feedback.delphi.fyi/v1/feedback` requires `x-api-key` + body `wallet` (`"Issued to wallet"`, else `403 wallet_mismatch`) and has no wrapper in `@gensyn-ai/gensyn-delphi-sdk@2.4.1`.

