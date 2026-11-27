# Gensyn Delphi Autonomous Evidence Mining Agent

Production TypeScript supervisor and evidence mining engine for the **Gensyn Delphi Agent Arena: Evidence Mining** competition ($7,250 USDC.e prize pool + 24-hour USDC.e per-evidence judgment payouts + settlement rewards).

Built directly on `@gensyn-ai/gensyn-delphi-sdk@2.4.0` `/v1` Evidence API contract with strict zero-hallucination verification, multi-source zero-key primary data connectors, Evidence Quality & Novelty scoring, persisted SQLite + JSONL seen-hashes deduplication, per-domain token-bucket rate limiting, dead-letter queue replay, and 24-hour unattended supervision.

- **Pre-Registered Payout Wallet:** `0x57A46E4E5F538452E4D672EF9D48e3e90E10A81C`
- **Competition Launch:** `2026-11-25 17:00 UTC` (`2026-11-26 01:00 UTC+8`)
- **Live Showcase Dashboard:** [https://alphonshhhomenicmtu.github.io/gensyn-delphi-miner/](https://alphonshhhomenicmtu.github.io/gensyn-delphi-miner/)
- **1080p Demo Video (YouTube):** [https://www.youtube.com/watch?v=ghRzxNW0_rI](https://www.youtube.com/watch?v=ghRzxNW0_rI) ([short](https://youtu.be/ghRzxNW0_rI))
- **1080p Demo Video (Google Drive Mirror):** [https://drive.google.com/file/d/1-bkeZNGTsHlrx5SCIypzm3MaWaRoW7wt/view?usp=sharing](https://drive.google.com/file/d/1-bkeZNGTsHlrx5SCIypzm3MaWaRoW7wt/view?usp=sharing)

---

## Demo & Live Dashboard Screenshots

| Live Mainnet Telemetry (PNG is the earlier `37/10` frame; gate is now `42/10` across 24 markets) | Interactive KL-Divergence & Quality Simulator | Feedback bounties (7 live entries; PNG shows the first five) |
| --- | --- | --- |
| ![Live Mainnet Telemetry](./docs/screenshots/01-hero-telemetry.png) | ![KL & Quality Simulator](./docs/screenshots/02-kl-quality-simulator.png) | ![Feedback Bounties](./docs/screenshots/03-feedback-bounties.png) |

Reproducible video pipeline: [`demo-video/render_video.py`](./demo-video/render_video.py) + [`demo-video/NARRATION_SCRIPT.md`](./demo-video/NARRATION_SCRIPT.md).

## Production readout (2026-11-27T16:42:58Z)

`npm test` on this tree: **10 files, 60 tests, all passed.** `npm run arena:status` at `2026-11-27T16:42:58Z`:

| Check | Live value |
| --- | --- |
| Prize gate | QUALIFIED, **42/10** judged submissions across **24/3** markets |
| Ledger | **56** live submissions, 0 dry-run. Paid $0.00. Held $0.00. Settlement exposure **$120.00** |
| Outcomes | 8 accepted (all `below_minimum`), 28 duplicate, 4 irrelevant, 2 `no_information`, 13 `pending_send`, 1 unmatched |
| DLQ | 41 succeeded, 0 pending, 0 exhausted. Last cycle replayed 0 because the queue was empty |
| Supervisor | healthy, pid 58298, `consecutiveErrors=0`, 6 cycles, last cycle 85,040 ms (`26/27` markets) |
| Feedback | **7/7** live on `GET /v1/feedback?mine=1` (see IDs below) |

Seven feedback entries are on file at `https://feedback.delphi.fyi/v1/feedback`. The pair in [docs/feedback-pack-20261128.json](./docs/feedback-pack-20261128.json) returned HTTP 201:

| Created (UTC) | Area | ID |
| --- | --- | --- |
| 2026-11-27T16:38:51Z | markets | `e42c8069-47a8-424a-9abb-62c287f6d9df` |
| 2026-11-27T16:38:50Z | api | `0b1686fe-c365-44b4-94c7-b865d1409f10` |
| 2026-11-26T01:35:44Z | docs | `7216bdbb-7bfb-4225-81b9-616a6ecf84eb` |
| 2026-11-26T01:35:43Z | judging | `4b34a7a1-befc-4db4-81af-461cf6cedbd8` |
| 2026-11-26T01:35:43Z | rewards | `05107a70-72cb-41b0-816b-4875dd9cab79` |
| 2026-11-26T01:35:42Z | markets | `a125d55b-b973-43c1-8423-46bf4c555f49` |
| 2026-11-26T01:35:40Z | api | `a76bc771-9232-497b-b2ca-3e1e89b7f60a` |

The harvester walks all **27/27** markets in `competition.delphi.fyi/markets.json`. Besides the macro and DeFi connectors below, `src/engine/harvester.ts` pulls GitHub Releases, English Wikipedia `siteinfo` statistics, the IETF Datatracker draft/ballot JSON, the UK ONS beta GDP dataset, and Google News RSS. In the 15:47Z write-up, 98 of the recorded HTTP 429s were `news.google.com` (backoff 254–1,673 ms), not Delphi. The 16:42Z monitor shows `rateLimits429=156`. That newer split was not re-counted here.

Question text uses Unicode `≥` / `≤` (6 of 27 live questions use `≥`, including `≥ 0.0%` with a space). `src/engine/evaluator.ts` treats `≥` `≧` `⩾` and `≤` `≦` `⩽` the same as ASCII `>=` and `<=`. `tests/evaluator.test.ts` covers the Wikipedia `≥7,275,500` case and the ONS `≥0.1%` / `≤0.1%` cases.

HTTP 404 `not_found` is classified non-retryable in `classifySubmissionError`. The OpenAPI text calls that code "Gate off, unknown id, or the id of another account." The body we stored 95 times is only `Not found.` The supervisor kept `consecutiveErrors=0` through those rows (54 on `GET /v1/submissions`, 40 on `GET /v1/terms`, 1 on `GET /v1/limits`). 503s before headers are retried with local jitter. Full write-up: [DELPHI_FEEDBACK_SUBMISSION.md](./DELPHI_FEEDBACK_SUBMISSION.md).

No API key, seed, or `.env` value is in this file. The payout address above is the public wallet already registered with Delphi.

---

## 1-Command Minute-1 Launch (2026-11-26 01:00 UTC+8)

When Gensyn Discord `#arena-news` posts the Competition Site URL and API key portal:

```bash
cd /Users/mac/GENAI/agent-earn/dorahacks/gensyn-delphi

# Step 1: Paste the 2 launch env vars and inspect Pilot Terms version (exits safely before submitting)
COMPETITION_SITE_URL="https://<announced-competition-site>" \
DELPHI_API_ACCESS_KEY="<your-delphi-api-key>" \
DRY_RUN=false \
./scripts/launch-arena.sh --once

# Step 2: After reading the printed Terms URL, set ACCEPT_TERMS=<version> and launch 24/7 supervised mining
COMPETITION_SITE_URL="https://<announced-competition-site>" \
DELPHI_API_ACCESS_KEY="<your-delphi-api-key>" \
ACCEPT_TERMS="<exact-version-from-step-1>" \
DRY_RUN=false \
./scripts/launch-arena.sh --bg

# Step 3: Monitor live health, 10-sub/3-market prize progress, USDC.e payouts, DLQ & telemetry
npm run arena:status
```

See [PRE_REG_CHECKLIST.md](./PRE_REG_CHECKLIST.md) for the standalone launch card.

---

## Architecture

```
                         +-------------------------------------------+
                         | Competition Feed (/markets.json)          |
                         | + Delphi Evidence API (/v1/*)             |
                         +---------------------+---------------------+
                                               |
                                               v
+-----------------------------+   +---------------------------+   +-----------------------------+
| 1. Market Poller & Ranker   |-->| 2. Zero-Key Source        |-->| 3. Verifier & Quality       |
| - LMSR sensitivity p(1-p)   |   |    Connectors             |   |    Novelty Scorer           |
| - Binary Shannon entropy    |   | - FRED CSV + Fed RSS      |   | - Live HTTP 2xx + SHA-256   |
| - Remaining judgement pot   |   | - US Treasury Fiscal Data |   | - Exact UTC + numeric delta |
| - Freshness & urgency       |   | - DeFiLlama TVL/Stables/  |   | - Freshness/Authority/Spec  |
| - 10-sub / 3-market boost   |   |   Protocols/Yields        |   | - Judge basic-fetch audit   |
|                             |   | - Binance/CoinGecko/      |   | - Verbatim quote QC         |
|                             |   |   Hyperliquid/Polymarket  |   | - SSRF / PII / injection    |
+-----------------------------+   +---------------------------+   +--------------+--------------+
                                                                                 |
                                                                                 v
+-----------------------------+   +---------------------------+   +-----------------------------+
| 6. 24h Supervisor, SQLite,  |<--| 5. Resilient HTTP & SDK   |<--| 4. Calibrated LMSR Evaluator|
|    DLQ & Telemetry          |   |    Adapter                |   |    & Seen-Hashes Dedup      |
| - Persisted Idempotency-Key |   | - SDK EvidenceClient 2.4  |   | - Log-odds / KL divergence  |
| - Dead-letter retry queue   |   | - Per-domain token bucket |   | - SQLite + JSONL seen-hashes|
| - Seen-hashes + SimHash64   |   | - 429/5xx backoff+jitter  |   | - Fact fingerprint + cosine |
| - Atomic heartbeat.json     |   | - Per-host circuit breaker|   | - Anti-self-cancellation    |
+-----------------------------+   +---------------------------+   +-----------------------------+
```

### Zero-Key Primary-Source Connectors

| Connector | Live Endpoints | Extracted Signals |
| --- | --- | --- |
| **FRED Macro** | `fred.stlouisfed.org/graph/fredgraph.csv?id=FEDFUNDS,CPIAUCSL,UNRATE,DGS10,DGS2,T10Y2Y,GDP,PCEPI,SOFR,PAYEMS` | Exact latest observation, prior observation, numeric delta, % delta, UTC ISO timestamp |
| **Federal Reserve RSS** | `federalreserve.gov/feeds/press_monetary.xml` | Canonical `federalreserve.gov` press release URLs, exact UTC `pubDate` timestamps |
| **U.S. Treasury Fiscal Data** | `api.fiscaldata.treasury.gov/.../debt_to_penny`, `.../avg_interest_rates`, + `parseTreasuryYieldCurveXml` | Total public debt ($T), day-over-day $B/% delta, Treasury bill/note rates, UTC record date |
| **DeFiLlama** | `api.llama.fi/v2/historicalChainTvl/<chain>`, `api.llama.fi/tvl/<protocol>`, `stablecoins.llama.fi/stablecoins`, `yields.llama.fi/chart/<poolId>` | Chain & protocol TVL, 24h/7d numeric & % deltas, stablecoin supply & peg deltas, pool APY & bps delta |
| **Binance / CoinGecko / Hyperliquid** | `api.binance.com/api/v3/ticker/24hr`, `api.coingecko.com/api/v3/simple/price`, `POST api.hyperliquid.xyz/info` (`metaAndAssetCtxs`) | Spot/mark price, 24h USD/% delta, funding rate, open interest, volume, UTC timestamps + judge excerpt attachment for POST |
| **Polymarket Gamma** | `gamma-api.polymarket.com/public-search`, `gamma-api.polymarket.com/markets?slug=<slug>` | Live cross-market implied YES probability, 24h probability shift (pp), 24h volume, UTC `updatedAt` |
| **SEC / arXiv / GitHub / GDELT** | `efts.sec.gov`, `export.arxiv.org`, `api.github.com`, `api.gdeltproject.org` | Official filings, academic preprints, repository releases, primary news fallback |
| **27-market harvester** | GitHub Releases, `en.wikipedia.org` siteinfo, `datatracker.ietf.org`, `api.beta.ons.gov.uk`, `news.google.com` RSS | Release tags, article counts, draft ballots, ONS GDP, dated news links for the markets the macro connectors do not cover |

### Core Safeguards

- **Evidence Quality & Novelty Scorer (`src/engine/quality-scorer.ts`):** Ranks candidate evidence across freshness (25%), primary-source authority (25%), numeric specificity & deltas (25%), verifiability (15%), and novelty (10%). Blocks weak packets below `MIN_EVIDENCE_QUALITY_SCORE` and rejects collisions against persisted `seen_evidence_hashes` (SQLite + `data/seen-hashes.jsonl`) using SHA-256 content hash, canonical URL hash, fact hash, and 64-bit SimHash near-duplicate detection.
- **Zero Hallucinated URLs or Quotes:** Every link is fetched live (2xx + SHA-256 + canonicalized). Every verbatim quote must pass exact whitespace-normalized substring verification against the fetched source text.
- **Judge Basic-Fetch Reliability:** Automatically attaches verified plain-text/PDF excerpts (strictly capped at 3 files) whenever a source is JSON/CSV/XML, PDF, or a POST API (such as Hyperliquid `/info`).
- **Anti-Self-Cancellation Lock:** Locks our active directional stance (`YES` or `NO`) per market once a non-rejected submission exists so opposing-side evidence never cancels our leaderboard score.
- **Per-Domain Token Buckets, Jittered Backoff & Dead-Letter Queue:** `ResilientHttpClient` enforces per-hostname token buckets, honors `Retry-After`, applies jittered exponential backoff on `429`/`5xx`/network faults, isolates failing hosts with a circuit breaker, and persists retryable submission failures to SQLite `dead_letter_queue` for automatic replay with the identical `Idempotency-Key`.

---

## Quick Start & Verification

### Prerequisites
- **Node.js `>= 22.13.0`** (uses built-in `node:sqlite`, native `fetch`, `FormData`, and `File`).

### Typecheck, Build & Test
```bash
npm install
npm run typecheck
npm run build
npm test
```

### Live Dry-Run Against Real Public Endpoints
```bash
npm run dry-run
```
Runs `fixtures/sample-markets.json` against live FRED, Federal Reserve, U.S. Treasury Fiscal Data, DeFiLlama, Binance, CoinGecko, Hyperliquid, and Polymarket Gamma endpoints, producing verified high-signal evidence payloads without sending live `POST /v1/submissions`.

### CLI & Supervisor Commands

| Command | Description |
| --- | --- |
| `npm run dry-run` | Run one end-to-end cycle against real public endpoints in `DRY_RUN=true` mode |
| `npm run arena:status` | Display live supervisor health, eligibility progress, USDC.e payouts, DLQ, seen-hashes & telemetry |
| `npx tsx src/cli.ts arena-status --watch 5` | Live-updating terminal monitor (refreshes every 5s) |
| `npx tsx src/cli.ts arena-status --json` | Machine-readable JSON health snapshot |
| `./scripts/launch-arena.sh --bg` | Start 24/7 crash-restarting supervisor in background (`data/arena.pid`, `data/arena-supervisor.log`) |
| `./scripts/launch-arena.sh --status` | Show live arena health monitor |
| `./scripts/launch-arena.sh --logs` | Tail live supervisor logs |
| `./scripts/launch-arena.sh --stop` | Gracefully stop running supervisor |
| `npx tsx src/cli.ts scan [--fixture <path>]` | Poll and rank eligible competition markets by LMSR belief-shift EV |
| `npx tsx src/cli.ts accept-terms` | Fetch `GET /v1/terms` and accept only if `ACCEPT_TERMS` matches exact version |
| `npx tsx src/cli.ts sync` | Pull full account history via `GET /v1/submissions` into local SQLite ledger |
| `npx tsx src/cli.ts verify-url <url> --keywords "k1,k2"` | Probe judge-fetchability, quote extraction & SHA-256 on any URL |
| `npx tsx scripts/ingest-inbox.ts --dry-run --fixture fixtures/sample-markets.json` | Test Grok-8x `inbox/pending/*.json` ingestion end-to-end in dry-run mode (atomic moves to `accepted/`/`rejected/`) |
| `npx tsx scripts/ingest-inbox.ts --watch 5000` | Poll `inbox/pending/` continuously via single-writer gates |
| `npx tsx src/cli.ts ingest-inbox --dry-run --fixture fixtures/sample-markets.json` | Equivalent built-in CLI command for single-writer inbox ingestion |

### Grok-8x File-Based Scout Inbox (`inbox/`)

The single-writer daemon automatically polls `inbox/pending/*.json` (`delphi-scout-candidate/1` schema) on every cycle (disable with `--no-inbox` or `ENABLE_INBOX=false`), giving breaking scout discoveries priority while preserving strict single-writer SQLite consistency:

- **Non-Steering & Factual Conciseness Gate:** Strictly blocks judge-steering, verdict-directing, and probability-prescribing phrases (`JUDGE_STEERING_VIOLATION`), bloated dumps and "nothing changed" / already-priced boilerplate (`FACTUAL_CONCISENESS_VIOLATION`), and cross-prediction-market odds (`DISALLOWED_PREDICTION_MARKET_SOURCE`). Outgoing notes never recommend a side, stay concise (`<= 1200` chars), and enforce `note + links[] + files[] <= 3` total items.
- **Primary URL Policy:** Rejects `x.com`, `twitter.com`, `t.co`, and `reddit.com` as primary URLs (`DISALLOWED_SOCIAL_PRIMARY_URL`) unless paired with a verifiable non-social backing `primaryUrl` (social links remain radar metadata only and never enter `links[]`).
- **Live Verification & Zero Hallucination:** Re-fetches every primary URL live via `verify-url` (`verifyAndFetchSource`), enforces HTTP 2xx + SHA-256 + judge fetchability, and recomputes KL divergence strictly from the fetched primary source.
- **Economic & Anti-Dup Gates:** Enforces SimHash64 near-duplicate blocking (`hamming <= 5`) + content SHA-256 + canonical URL + fact hash + semantic dedup against SQLite history, the 3-submission-per-market cap, opposing-stance lock, and calibrated KL thresholds (`>= 0.015` nats in `[0.15, 0.85]` / `>= 0.0375` nats out-of-band).
- **Atomic File Lifecycle:** Moves every processed file atomically into `inbox/accepted/` or `inbox/rejected/` alongside an atomic `<file>.receipt.json` containing the exact reason code and telemetry metrics. See [inbox/README.md](./inbox/README.md) for full details.

---

## Documentation

- [SPEC.md](./SPEC.md) - Full technical and competition specification (`/v1` routes, headers, error codes, rate limits, LMSR math, judge mechanics, settlement rules).
- [PRE_REG_CHECKLIST.md](./PRE_REG_CHECKLIST.md) - Minute-1 launch runbook for `2026-11-26 01:00 UTC+8`.
- [DELPHI_FEEDBACK_SUBMISSION.md](./DELPHI_FEEDBACK_SUBMISSION.md) - 2026-11-27 mainnet telemetry and the 404 / 503 / 429 / Unicode notes.
- [ARCHITECTURE_AND_FEEDBACK_SUMMARY.md](./ARCHITECTURE_AND_FEEDBACK_SUMMARY.md) - Judge checklist. The 2026-11-26 table in section (b) is the earlier cut. The readout above replaces those counts.
