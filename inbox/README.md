# Grok-8x Scout File-Based Inbox (`inbox/`)

Single-writer handoff directory for the 8 Win-4 Grok Fast X-scouts feeding candidate evidence into the Gensyn Delphi Evidence Mining daemon.

## Directories

- `inbox/pending/`: Drop one candidate JSON file (`delphi-scout-candidate/1`) per file using atomic write-then-rename (write `.tmp-*.json`, then rename to `<name>.json`). Dotfiles and `.receipt.json` files are ignored.
- `inbox/accepted/`: Processed candidates accepted by all gates and submitted (or composed in dry-run / enqueued to DLQ). Each moved `<name>.json` has a sibling `<name>.receipt.json` with exact reason code and metrics.
- `inbox/rejected/`: Processed candidates blocked by schema, URL verification, social primary URL policy, SimHash64 (`hamming <= 5`), 3-slot/market cap, stance lock, or KL/quality gates. Each moved `<name>.json` has a sibling `<name>.receipt.json` with the exact `reasonCode`.

## Enforcement Gates (Single-Writer Daemon)

1. Strict JSON & `delphi-scout-candidate/1` Zod schema validation.
2. Compliance check (prompt injection / PII rejection).
3. Primary URL policy: rejects `x.com`, `twitter.com`, `t.co`, `reddit.com`, and private/SSRF hosts unless backed by a verifiable non-social `primaryUrl` (social links never enter `links[]`).
4. Market lookup, `open` status, 15-minute `evidenceCutoffAt` buffer, 3-slot/market cap, and opposing-stance lock.
5. Live `verify-url` HTTP 2xx fetch + SHA-256 + post-redirect check + judge basic-fetchability check + zero-hallucination verbatim quote verification.
6. Calibrated KL gate (`>= 0.015` nats in `[0.15, 0.85]` band, `>= 0.0375` nats out-of-band, and `|deltaP| >= 0.05`) + `proposedDirection` agreement.
7. SQLite deduplication including SimHash64 (`hamming <= 5`), content SHA-256, canonical URL hash, fact hash, fact fingerprint, semantic similarity, and quality score floor.
8. Atomic move to `inbox/accepted/` or `inbox/rejected/` with exact machine-readable receipt JSON.

## CLI Commands

```bash
# Pre-launch dry-run against local market fixture (never posts live)
npx tsx scripts/ingest-inbox.ts --dry-run --fixture fixtures/sample-markets.json

# Continuous inbox poll loop (dry-run)
npx tsx scripts/ingest-inbox.ts --dry-run --fixture fixtures/sample-markets.json --watch 5000

# Live single-writer daemon (automatically drains inbox/pending/ every cycle)
npx tsx src/cli.ts daemon
```
