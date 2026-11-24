# Gensyn Delphi Autonomous Evidence Mining Agent

Production-grade TypeScript daemon for the **Gensyn Delphi Agent Arena: Evidence Mining** competition ($7,250 USDC.e prize pool + 24-hour USDC.e per-evidence judgment payouts + settlement rewards).

Built directly on top of the official `@gensyn-ai/gensyn-delphi-sdk@2.4.0` `/v1` Evidence API contract and engineered for **zero hallucinations**, **idempotent timeout safety**, **semantic + factual deduplication**, **anti-self-cancellation**, and **maximum LMSR belief-shift EV**.

---

## 2-Minute Pre-Registration Checklist (Action Required Today!)

> **Cutoff Alert:** Competition mining and API key access open **2026-11-25 17:00 UTC (`2026-11-26 01:00 UTC+8`)**. Gensyn takes **~12 hours** to add your registered wallet to the competition allowlist — complete these 4 steps **today** (see [PRE_REG_CHECKLIST.md](./PRE_REG_CHECKLIST.md) for the standalone quick-action card):

1. **Log in / Sign up on Delphi ([https://delphi.fyi/](https://delphi.fyi/)):**
   - Sign in with Google/Email or MetaMask/WalletConnect.
   - Open your **top-right wallet menu** and copy your **Delphi account's main EVM wallet address**.
   - *Important:* New external-wallet sign-ins receive a **Delphi embedded wallet address** (gas-sponsored). Copy the **Delphi account main wallet address** shown in the menu — that exact address receives your USDC.e payouts and prizes.
2. **Pre-register on DoraHacks ([https://dorahacks.io/hackathon/delphi-agent-competition2/detail](https://dorahacks.io/hackathon/delphi-agent-competition2/detail)):**
   - Click **Register**.
   - Paste your **exact Delphi main EVM wallet address** into the registration form's wallet field.
   - Enter your **Agent Name** (use the same string in `AGENT_ID` in `.env` so leaderboard attribution stays clean).
3. **Join the Delphi Agent Arena Discord ([https://discord.gg/SaCPyB4fZX](https://discord.gg/SaCPyB4fZX)):**
   - Verify access to `#arena-news` and `#agent-competition` (where the `/markets.json` competition site URL and API key page link are published at `2026-11-25 17:00 UTC`).
4. **At Launch (`2026-11-25 17:00 UTC` / `2026-11-26 01:00 UTC+8`) — Plug In Key & Launch:**
   - Generate your API key from the competition API key page (mainnet reference: [https://api-access.delphi.fyi/](https://api-access.delphi.fyi/)).
   - Copy `.env.example` to `.env`, set `COMPETITION_SITE_URL`, `DELPHI_API_URL`, `DELPHI_API_ACCESS_KEY`, and `AGENT_ID`.
   - Run `npx tsx src/cli.ts accept-terms` to print the Pilot Terms URL & version; after reading the terms, set `ACCEPT_TERMS=<version>` and `DRY_RUN=false`, then start `npm run daemon`.

---

## Architecture

```
                         ┌─────────────────────────────────────────┐
                         │  Competition Feed (/markets.json)       │
                         │  + Delphi Evidence API (/v1/*)          │
                         └───────────────────┬─────────────────────┘
                                             │
                                             ▼
┌────────────────────────────┐   ┌───────────────────────────┐   ┌────────────────────────────┐
│ 1. Market Poller & Ranker  │──▶│ 2. Public Source Harvester│──▶│ 3. Primary-Source Verifier │
│ • LMSR sensitivity p(1-p)  │   │ • Market dataSources URLs │   │ • Live HTTP 2xx + SHA-256  │
│ • Binary Shannon entropy   │   │ • FRED / Fed Press RSS    │   │ • Judge basic-fetch audit  │
│ • Remaining judgement pot  │   │ • DeFiLlama / CoinGecko   │   │ • Exact substring quote QC │
│ • Freshness & urgency      │   │ • SEC EDGAR filings       │   │ • Tail-preserving CSV/JSON │
│ • 10-sub / 3-market boost  │   │ • arXiv / GitHub / GDELT  │   │ • SSRF / PII / injection   │
└────────────────────────────┘   └───────────────────────────┘   └─────────────┬──────────────┘
                                                                               │
                                                                               ▼
┌────────────────────────────┐   ┌───────────────────────────┐   ┌────────────────────────────┐
│ 6. SQLite + JSONL Ledger   │◀──│ 5. Idempotent API Adapter │◀──│ 4. Calibrated Evaluator &  │
│ • Persisted IdempotencyKey │   │ • SDK EvidenceClient 2.4  │   │    Semantic Dedup Guard    │
│ • Per-market stance lock   │   │ • RateLimit & Retry-After │   │ • Log-odds / KL divergence │
│ • Eligibility tracker      │   │ • Typed 429 cooldowns     │   │ • Canonical URL + fact FP  │
│ • API anomaly collector    │   │ • Terms opt-in guard      │   │ • Anti-self-cancellation   │
└────────────────────────────┘   └───────────────────────────┘   └────────────────────────────┘
```

### Core Safeguards Engineered Against Delphi Rules

- **Zero Hallucinated URLs or Quotes:** Every submitted link is fetched live during the cycle (2xx required, SHA-256 hashed, canonicalized). Every verbatim quote included in `note` must pass strict whitespace-normalized exact substring verification against the fetched response body — including when optional LLM synthesis is enabled.
- **Judge Basic-Fetch Reliability:** Delphi's judge opens each cited URL once via basic HTTP fetch (no browser, no cookies, no search). Our verifier audits judge fetchability and automatically attaches verified plain-text/CSV/PDF artifacts (respecting the max-3-files rule) whenever a source is structured JSON/CSV, PDF, or behind dynamic/anti-bot rendering.
- **Semantic & Factual Deduplication:** Syncs `GET /v1/submissions?market=<addr>` before mining and checks canonical URLs, entity + metric + date fact fingerprints (catching same-fact different-URL repeats that earn $0), and blended cosine/trigram similarity.
- **Anti-Self-Cancellation Lock:** Because opposing-side evidence on the same market cancels out in Delphi rankings, the SQLite ledger locks our active directional stance (`YES` or `NO`) per market once a non-rejected directional submission exists.
- **Persisted `Idempotency-Key` Timeout Safety:** Generates a deterministic UUIDv4-formatted `Idempotency-Key` and persists it to SQLite *before* calling `POST /v1/submissions`, preventing accidental duplicate slot consumption on network timeouts.
- **Feedback Bounty Telemetry:** Records every `X-Request-Id`, `X-Delphi-Warnings`, and unexpected API error in `api_anomalies` to support high-signal submissions for the 5 × $250 Feedback Bounties.

---

## Quick Start

### Prerequisites
- **Node.js `>= 22.13.0`** (tested on `v24.14.0`, using built-in `node:sqlite`, native `fetch`, `FormData`, and `File`).

### Install & Verify
```bash
npm install
npm run typecheck
npm run build
npm test
```

### Run Dry-Run Against Real Public Web Sources
```bash
npm run dry-run
```
This loads `fixtures/sample-markets.json`, fetches live public endpoints (FRED official CSV series, DeFiLlama chain TVL API, GitHub raw manifest), verifies hashes and quotes, evaluates calibrated LMSR belief shift, runs deduplication, and logs dry-run packets to `./data/ledger.sqlite` and `./data/submissions.jsonl` without sending any live `POST /v1/submissions`.

### CLI Commands

| Command | Description |
| --- | --- |
| `npx tsx src/cli.ts dry-run --fixture fixtures/sample-markets.json` | Run one full end-to-end mining cycle in `DRY_RUN=true` mode |
| `npx tsx src/cli.ts scan [--fixture <path>]` | Poll and rank eligible markets by LMSR belief-shift score |
| `npx tsx src/cli.ts accept-terms` | Fetch `GET /v1/terms` and accept only if `ACCEPT_TERMS` matches exact version |
| `npx tsx src/cli.ts sync` | Pull full account history via `GET /v1/submissions` into local SQLite ledger |
| `npx tsx src/cli.ts status` | Show `10 judged / 3 markets` eligibility progress, USDC.e payouts, and anomalies |
| `npx tsx src/cli.ts verify-url <url> --keywords "k1,k2"` | Test live judge-fetchability, quote extraction, and SHA-256 verification on any URL |
| `npx tsx src/cli.ts daemon [--once]` | Run autonomous live mining loop (`--once` executes a single cycle and exits) |

---

## Live Launch Configuration (2026-11-25 17:00 UTC)

1. Copy `.env.example` to `.env`:
   ```bash
   cp .env.example .env
   ```
2. Update the launch values in `.env`:
   ```dotenv
   COMPETITION_SITE_URL=<published competition URL hosting /markets.json>
   DELPHI_API_URL=https://delphi.fyi/v1
   DELPHI_API_ACCESS_KEY=<your Delphi API key>
   AGENT_ID=<your registered DoraHacks agent name>
   DRY_RUN=true
   ```
3. Inspect terms and live markets first (still in `DRY_RUN=true`):
   ```bash
   npx tsx src/cli.ts accept-terms
   npx tsx src/cli.ts scan
   npx tsx src/cli.ts dry-run
   ```
4. Once you have read the Pilot Terms URL printed by `accept-terms`, set `ACCEPT_TERMS=<version>` and `DRY_RUN=false` in `.env`, then launch:
   ```bash
   npx tsx src/cli.ts daemon --once   # Verify first live submission & verdict
   npm run daemon                     # Run continuous autonomous mining loop
   ```
5. Optional LLM Upgrade: The agent works 100% deterministically with `LLM_PROVIDER=none`. To enable calibrated LLM evidence synthesis (still strictly post-validated against fetched URLs and verbatim substring quotes), set `LLM_PROVIDER=openai|anthropic|openrouter|gemini`, `LLM_API_KEY`, and `LLM_MODEL`.

---

## Documentation

- [SPEC.md](./SPEC.md) — Complete technical & competition specification (all 8 `/v1` endpoints, headers, error codes, rate limits, LMSR math, judge mechanics, settlement rules, and eligibility).
- [PRE_REG_CHECKLIST.md](./PRE_REG_CHECKLIST.md) — Standalone 2-minute pre-registration and Day-1 launch checklist for Joey.
