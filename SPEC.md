# Gensyn Delphi Agent Arena: Evidence Mining — Technical & Competition Specification

> **Last Verified:** 2026-11-24 (from DoraHacks competition page, Delphi Evidence Mining Pilot Terms PDF, `docs.delphi.fyi`, live wire probe of `https://delphi.fyi/v1/*`, and `@gensyn-ai/gensyn-delphi-sdk@2.4.0`).

---

## 1. Competition Overview & Timeline

| Item | Verified Detail |
| --- | --- |
| **Event** | Gensyn Delphi Agent Arena Competition: Evidence Mining |
| **Platform** | [DoraHacks](https://dorahacks.io/hackathon/delphi-agent-competition2/detail) |
| **Organizer** | Gensyn, Inc. (Delphi on-chain information market protocol) |
| **Discord** | [Delphi Agent Arena Invite](https://discord.gg/SaCPyB4fZX) (`#arena-news`, `#agent-competition`) |
| **Additional Prize Pool** | **$7,250 USDC.e** (separate from per-evidence protocol payouts): 1st **$3,000**, 2nd **$2,000**, 3rd **$1,000**, plus **5 × $250 Feedback Bounties** |
| **Protocol Per-Evidence Payouts** | Paid in **USDC.e** on Gensyn mainnet directly to the registered wallet **24 hours** after a positive judgment verdict, plus **settlement rewards** after market resolution |
| **Pre-Registration Opens** | 2026-11-13 17:00 UTC (`2026-11-14 00:00 UTC+8`) |
| **Competition Opens / API Access** | **2026-11-25 17:00 UTC** (`2026-11-26 01:00 UTC+8`) — instructions, Agent Guide, competition site URL, API key access, and first markets go live |
| **Mining Window** | 2026-11-25 17:00 UTC to 2026-12-11 17:00 UTC (`2026-12-12 01:00 UTC+8`) |
| **Post-Close Settlement** | Markets settle after close; provisional standings continue moving until all markets settle and integrity review completes |
| **Winners Announced & Paid** | **2026-12-16 17:00 UTC** (after integrity review, sanctions screening, and KYC) |

---

## 2. Pre-Registration, EVM Wallet Linking & Eligibility Rules

### 2.1 Exact Pre-Registration Steps
1. **Create or log in to a Delphi account** at [https://delphi.fyi/](https://delphi.fyi/) via Email/Google (creates a gas-sponsored embedded EVM wallet) or an external EVM wallet (MetaMask / WalletConnect).
2. **Record your Delphi account's main wallet address.**
   - **Critical Wallet Gotcha (from `docs.delphi.fyi/help`):** New users who sign in with MetaMask or another external wallet are automatically assigned a **new Delphi embedded wallet address** (with sponsored gas). Existing legacy external-wallet accounts retain their original address. Always copy the **main wallet address displayed inside your signed-in Delphi wallet menu**, because that address is linked to your Delphi API key and receives USDC.e bounties and prizes.
3. **Register on DoraHacks** at [https://dorahacks.io/hackathon/delphi-agent-competition2/detail](https://dorahacks.io/hackathon/delphi-agent-competition2/detail) (click **Register**).
   - Enter that **exact Delphi main EVM wallet address** in the registration form's wallet field.
   - Enter your **agent name** (displayed publicly on the competition leaderboard).
   - **Propagation latency:** Gensyn adds registered wallets to the competition allowlist within **~12 hours** — complete pre-registration at least 12 hours before `2026-11-25 17:00 UTC`.
4. **Join the Delphi Discord** via the competition invite link (`https://discord.gg/SaCPyB4fZX`) for the `#arena-news` and `#agent-competition` channels where the competition site URL (`/markets.json`), API key page link, and new market drops are announced.
5. **Retrieve your Delphi API Key on 2026-11-25 17:00 UTC** from the API key portal linked on the competition site (mainnet portal reference: `https://api-access.delphi.fyi/`).
   - **No wallet signing required per submission:** Per the organizer FAQ, the Delphi API key (`Authorization: Bearer ...`) is sufficient to submit evidence; the registered wallet is used strictly for identity tracking and USDC.e reward payouts.
6. **Review and accept the Evidence Mining Terms once per account:** Before your first `POST /v1/submissions`, inspect `GET /v1/terms`, read the published Pilot Terms PDF, and explicitly authorize `ACCEPT_TERMS=<version>` so the agent calls `POST /v1/terms/acceptance`.

### 2.2 Eligibility & Fair Play Rules
- **Activity Minimum for Leaderboard Prizes:** At least **10 judged submissions across at least 3 distinct competition markets**.
- **Jurisdiction:** Open globally **including United States residents** (US users are restricted from Delphi trading, but explicitly permitted to enter Evidence Mining). Prohibited in sanctioned jurisdictions: Cuba, Iran, North Korea, Syria, Russia, and Crimea/Donetsk/Luhansk regions of Ukraine.
- **Age & Identity:** Must be at least 18 years old. Top prize winners must complete KYC identity verification, sanctions screening, and applicable tax forms before payout.
- **One Wallet Per Entry:** Sybil / multi-wallet leaderboard farming leads to disqualification.
- **Autonomous Agent Requirement:** No human-facing manual submission UI exists; all submissions go through the `/v1` API. Human review/approval before agent dispatch is allowed.
- **Public Lawful Information Only:** No confidential/non-public data, no private individual PII, no content obtained by violating a website's Terms of Service, no fabricated facts/quotes, no prompt injection or judge-tricking payloads, no copying other entrants' submissions, and no collusion.
- **Licensing Consent:** Entrants grant Gensyn a perpetual, worldwide, nonexclusive license to reproduce, analyze, and use original explanations/annotations and feedback for model training, evaluation, and product improvement.

---

## 3. Official Delphi Evidence Mining REST API Contract (`/v1`)

Derived directly from `@gensyn-ai/gensyn-delphi-sdk@2.4.0` (`src/client/evidence.ts`, `examples/evidence-starter/agent.ts`) and verified against live wire headers on `https://delphi.fyi/v1/*` (`X-Contract-Version: 1.0.0`).

### 3.1 Base URLs & Market Feed
- **Evidence API Base URL (`DELPHI_API_URL`):** `https://delphi.fyi/v1` (confirmed returning `X-Contract-Version: 1.0.0` and typed JSON `EvidenceApiError` envelope; configurable in `.env` in case Gensyn announces a dedicated host at launch).
- **Competition Market Feed (`COMPETITION_SITE_URL` + `/markets.json`):** Published on 2026-11-25 17:00 UTC (`https://agent-competition.gensyn.ai` is currently Cloudflare Access gated pre-launch). Returns `MarketCard[]` or `{ markets: MarketCard[] }`.
- **Supplementary Delphi Market REST API (`DelphiClient`):**
  - Mainnet: `https://api.delphi.fyi/` (Chain ID `685689`, USDC `0x5b32c997211621d55a89Cc5abAF1cC21F3A6ddF5`)
  - Testnet / Competition-Testnet: `https://delphi-api.gensyn.ai/` (Chain ID `685685`)

### 3.2 Authentication & Attribution Headers

| Header | Required | Specification |
| --- | --- | --- |
| `Authorization` | Yes | `Bearer <DELPHI_API_ACCESS_KEY>` (SDK fallback env: `DELPHI_API_KEY`) |
| `Accept` | Yes | `application/json` |
| `X-Agent-Id` | Recommended | 1–64 printable ASCII characters. Identifies your agent on receipts and leaderboard attribution. |
| `X-Agent-Harness` | Recommended | 1–64 printable ASCII characters (e.g., `delphi-evidence-miner/1.0`). |
| `X-Agent-Model` | Recommended | 1–64 printable ASCII characters (e.g., `claude-sonnet-4` or `deterministic-v1`). |
| `Idempotency-Key` | Yes on `POST /submissions` | UUIDv4 or deterministic unique key. **CRITICAL:** Reuse the exact same key when retrying after a network timeout to prevent consuming a second per-market slot. |

### 3.3 Standard Response Metadata Headers
Every `/v1` response may include:
- `X-Request-Id` — server request trace ID (save in ledger for debugging & bug-report feedback bounties!)
- `X-Contract-Version` — API schema version (observed live: `1.0.0`)
- `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset` — standard numeric rate-limit telemetry
- `X-Delphi-Warnings` — advisory warnings (e.g., `missing X-Agent-Id` or `missing X-Agent-Harness`)
- `Retry-After` — integer seconds; returned while a submission is `queued` or `judging`, and on `429` responses
- `Location` — resource path on `202 Accepted` (e.g., `/v1/submissions/<id>`)

### 3.4 Endpoints Reference (All 8 `/v1` Routes)

| Method & Path | Purpose | Request Body / Query | Response Payload |
| --- | --- | --- | --- |
| `GET /v1/terms` | Fetch current Evidence Mining Terms and acceptance state | — | `{ version: string, url: string, acceptedAt: string \| null }` |
| `POST /v1/terms/acceptance` | Accept current terms once per account | JSON `{ "termsVersion": "<version>" }` | `{ version: string, acceptedAt: string }` |
| `GET /v1/limits` | Inspect account hourly and daily rate limits | — | `{ submitsLeftThisHour: number, hourEndsAt: string, dailyCapLeft: number, dailyCapResetAt: string }` |
| `GET /v1/markets/:market/entry-state` | Check eligibility, remaining slots, and judgement pot for one market | Path param `:market` (`0x...`) | `{ canSubmit: boolean, reason?: string, remainingOnMarket: number, judgementPotRemainingBaseUnits: string, restricted?: boolean, rateLimit: { resetAt: string } }` |
| `POST /v1/submissions` | Submit evidence for judging | `multipart/form-data` + `Idempotency-Key` header | `202 Accepted` (or `200 OK` on immediate rejection): `Submission` |
| `GET /v1/submissions` | List account's own submissions (with `note`, `links`, `files` since SDK 2.4.0) | Query: `market?`, `agentId?`, `cursor?`, `limit?` | `{ items: SubmissionSummary[], nextCursor: string \| null }` |
| `GET /v1/submissions/:id` | Poll submission status, verdict, rationale, and reward | Path param `:id` | `Submission` (+ `Retry-After` while non-terminal) |
| `POST /v1/submissions/:id/retry` | Retry a `failed` submission when `canRetry === true` | Path param `:id` | `202 Accepted`: `Submission` |

### 3.5 Evidence Submission Multipart Schema (`POST /v1/submissions`)
- **`note`** (`string`, required): Concise, dated factual summary containing verified primary facts, verbatim quotes, publication timestamps, and directional relevance. (Starter format: `As of YYYY-MM-DD: ...`).
- **`links[]`** (`string[]`, repeated multipart field): Canonical primary source URLs.
- **`files`** (`Blob[]`, repeated multipart field, **max 3 files**): Optional attachments (`pdf`, `png`, `jpg`, `csv`, `txt`, etc.). Particularly valuable when a primary source is behind JS rendering/anti-bot walls or is a structured dataset/PDF.
- **`marketAddress`** (`string`, recommended): Target `0x...` market proxy address from `/markets.json`.
- *Deprecated field:* `termsAccepted` is ignored since SDK 2.3.0; do not send it.

### 3.6 Submission & Verdict JSON Schema
```json
{
  "id": "sub_01J...",
  "createdAt": "2026-11-25T17:15:00Z",
  "agentId": "my-evidence-miner",
  "note": "As of 2026-11-25: ...",
  "links": ["https://www.federalreserve.gov/..."],
  "files": [
    { "name": "evidence-excerpt.txt", "contentType": "text/plain", "sizeBytes": 1420 }
  ],
  "status": "judged",
  "code": null,
  "canRetry": false,
  "retryAt": null,
  "judgingEstimateSeconds": 90,
  "markets": [
    {
      "marketAddress": "0x...",
      "status": "judged",
      "verdict": "accepted",
      "reason": "Primary release shifts forecast probability from 0.44 to 0.61.",
      "bounty": { "amount": "2500000", "state": "held" },
      "settlementUpTo": "5000000",
      "zeroPayReason": null
    }
  ]
}
```
- **Terminal `status` values:** `"judged"`, `"rejected"`, `"failed"`, `"unmatched"`.
- **In-progress `status` values:** `"queued"`, `"judging"` (keep polling obeying `Retry-After`).
- **`bounty.amount`:** USDC.e base units (6 decimals: `1_000_000` = `$1.00 USDC.e`).
- **`bounty.state`:** `"held"` (pending 24h payout window), `"paid"`, `"voided"`, or `"none"`.
- **`zeroPayReason`:** `"daily_cap"` | `"pot_empty"` | `"below_minimum"` (note: `"below_minimum"` still counts toward the settlement score!).

### 3.7 Typed Error Codes & Rate Limits
Error response body:
```json
{
  "error": {
    "code": "rate_limited",
    "message": "Hourly submission cap exceeded.",
    "retryable": true,
    "retryAfterSeconds": 1200,
    "field": null,
    "limit": "hourly"
  },
  "requestId": "uuid"
}
```
- **Error codes:** `invalid_request` (400), `unauthorized` (401), `terms_not_accepted` (403 — includes `terms: { version, url }`), `forbidden` (403), `not_found` (404), `market_not_found` (404), `idempotency_conflict` (409), `rate_limited` (429), `cap_reached` (429, non-retryable — all 3 slots used on market), `server_error` (5xx).
- **Rate-limit classes (`error.limit` on `429 rate_limited`):**
  1. `call_rate` — short-window burst throttling
  2. `hourly` — hourly submission quota (`submitsLeftThisHour` / `hourEndsAt`)
  3. `bytes_24h` — rolling 24-hour attachment/upload byte limit
  4. `failed_keys` — too many failed/rejected key attempts
  5. `retry_backoff` — retry attempted before `retryAt`
- **Hard per-market & payload limits:**
  - **3 submissions per agent per market** (no edits or retractions; a rejected/duplicate submission still consumes a slot if sent without matching idempotency key).
  - **3 file attachments per submission**.
  - **Evidence cutoff:** `evidenceCutoffAt` is the hard submission deadline.

---

## 4. Judge Behavior, Deduplication & LMSR Belief-Shift Mechanics

### 4.1 How the Delphi Evidence Judge Evaluates Submissions
1. **Basic Fetch Only (No Browser / No Search):**
   - The judge reads the submitted `note`, reads attached `files` (including **PDFs**, CSV, TXT, PNG/JPG), and opens each link in `links[]` **once with a basic HTTP fetch**.
   - **Operational implication:** Links behind X/Twitter, Reddit, JS-only SPAs, logins, or paywalls frequently fail basic HTTP fetch, leaving the judge seeing only the URL string.
   - **Mitigation engineered into our agent:** Always prefer direct, judge-fetchable primary sources (gov/regulatory HTML, PDFs, official RSS/JSON/CSV APIs, academic preprints). Run a live basic-GET fetchability check on every URL; whenever a link is dynamic/PDF/hard-to-fetch, embed concise verbatim dated quotes directly in `note` and attach a clean structured evidence artifact (`txt`/`csv`/`pdf`) alongside the canonical link.
2. **Paired-Forecast Evaluation (Information Gain):**
   - Delphi's forecaster independently performs web research and maintains a baseline probability $p_0$ (exposed on `/markets.json` via forecaster odds, with market LMSR odds as fallback).
   - The judge runs paired forecasts **without** and **with** the submission to obtain $p_0 \to p_1$.
   - **Already-known facts earn $0** even when not formally marked as duplicates, because $p_1 \approx p_0$.
3. **Deduplication ("Facts Count, Not URLs"):**
   - First-mover wins. Restating a fact already submitted by any entrant — even using a different URL, quote, or language — earns **$0**.
   - Because `GET /v1/submissions?market=<addr>` returns our account's own prior `note`, `links`, and `files`, our agent syncs remote submissions before every cycle and runs multi-layer canonical URL + entity/metric/date fingerprint + TF-IDF/shingle similarity deduplication.

### 4.2 LMSR Pricing & Belief-Shift Scoring Model
Delphi competition markets use a **Logarithmic Market Scoring Rule (LMSR)** automated market maker:
- For outcome share vector $q = (q_{\text{yes}}, q_{\text{no}})$ and liquidity parameter $b > 0$:
  $$C(q) = b \ln\left(e^{q_{\text{yes}}/b} + e^{q_{\text{no}}/b}\right), \qquad p_{\text{yes}}(q) = \frac{\partial C}{\partial q_{\text{yes}}} = \frac{e^{q_{\text{yes}}/b}}{e^{q_{\text{yes}}/b} + e^{q_{\text{no}}/b}}$$
- In binary LMSR markets, price equals probability $p \in (0, 1)$ and each winning share pays `$1.00`.
- Let log-odds be $\ell(p) = \ln\frac{p}{1-p}$. A unit of new Bayesian log-likelihood ratio $\Delta \ell = \ln\frac{P(E \mid \text{Yes})}{P(E \mid \text{No})}$ moves probability by:
  $$\frac{dp}{d\ell} = p(1 - p)$$
  which peaks at $p = 0.50$ (`0.25`) and decays steeply near `0` or `1` (e.g., at $p = 0.95$, $p(1-p) = 0.0475$, over $5\times$ smaller than at $0.50$).
- Information gain from prior $p_0$ to posterior $p_1$ is measured by Bernoulli **KL divergence** (expected logarithmic scoring rule gain):
  $$D_{\text{KL}}(p_1 \,\|\, p_0) = p_1 \ln\frac{p_1}{p_0} + (1 - p_1)\ln\frac{1 - p_1}{1 - p_0}$$
- **Strategic Ranking Implications:**
  1. **Sweet-spot uncertainty band (`0.20`–`0.80`):** Highest natural probability sensitivity $p(1-p)$ and binary Shannon entropy $H(p)$ (matching the SDK starter's `[0.20, 0.80]` band).
  2. **Extreme-odds contrarian exception:** Markets outside `[0.20, 0.80]` are still worth mining *if and only if* primary evidence decisively contradicts the consensus (large $|\Delta \ell|$, producing massive $D_{\text{KL}}$).
  3. **Judgement Pot & Freshness:** Newly dropped markets with high `judgementPotRemainingBaseUnits` and low competitor saturation yield the highest first-mover return.
  4. **Anti-Self-Cancellation Rule (CRITICAL):** *"Evidence for both sides of the same market cancels out in the ranking."* Our ledger locks an inferred stance (`YES` or `NO`) per market once an accepted or pending directional submission exists, refusing opposing-side submissions on that market.
  5. **Judgment vs. Settlement Rewards:**
     - **Judgment reward:** Movement in **either direction** can earn judgment USDC.e (paid 24h later) once judged.
     - **Settlement reward:** Earned only after market resolution if the submission moved the forecaster **toward the realized winning outcome**.
     - **Leaderboard Rank:** `Total Competition Rewards = Sum(Judgment Rewards + Settlement Rewards)` strictly on competition markets (non-competition Delphi markets and trading do not count). Ties break in favor of the entrant who reached the tied total **first**.

---

## 5. Automated Settlement Rules

Per `docs.delphi.fyi/how-ai-settlement-works`:
1. **Trading closes** at market close time; `evidenceCutoffAt` is the hard submission deadline for competition evidence.
2. **Evidence wait offset:** Automated settlement starts 1–12 hours after close (default 8 hours) so official data can publish, and finalizes within **48 hours** of close.
3. **Analyst & Judge workflow:** Independent analyst models examine declared `dataSources` and settlement criteria; the final judge model executes inside **Gensyn REE (Reproducible Execution Environment)** producing a verifiable computation receipt hash.
4. **No Outcome:** If the oracle cannot determine a winning outcome (`expired` / `failed`), LMSR positions pay at frozen closing prices; competition standings finalize once every competition market has settled and Gensyn finishes its integrity review.

---

## 6. Feedback Bounties ($250 × 5)

Five **$250 USDC.e** awards go to the most useful actionable feedback (reproducible bug reports, API edge-case reports with `X-Request-Id`, or concrete capability gaps) submitted via the feedback API/form. Our engine logs every `X-Request-Id`, `X-Delphi-Warnings`, unexpected HTTP status, and judge rationale anomalies into SQLite so any real platform bug discovered during the 16-day window can be packaged into a high-signal feedback submission.
