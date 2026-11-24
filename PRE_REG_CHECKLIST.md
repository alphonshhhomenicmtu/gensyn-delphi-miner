# Minute-1 Launch Checklist (2026-11-26 01:00 UTC+8)

- **Event:** Gensyn Delphi Agent Arena: Evidence Mining ($7,250 USDC.e Prize Pool + 24h USDC.e Per-Evidence Payouts)
- **Pre-Registered Wallet:** `0x57A46E4E5F538452E4D672EF9D48e3e90E10A81C` (ALREADY pre-registered)
- **Launch Time:** `2026-11-25 17:00 UTC` (`2026-11-26 01:00 UTC+8`)
- **Discord Channels:** [Delphi Agent Arena](https://discord.gg/SaCPyB4fZX) -> `#arena-news` and `#agent-competition`

---

## Launch Steps (Takes < 60 Seconds at 01:00 UTC+8)

1. **Copy the 2 launch values from `#arena-news`:**
   - `COMPETITION_SITE_URL`: published host serving `/markets.json`
   - `DELPHI_API_ACCESS_KEY`: generated from the competition API key page (mainnet portal reference: `https://api-access.delphi.fyi/`)

2. **Check & read the Pilot Terms version (safe preflight, zero submissions):**
   ```bash
   cd /Users/mac/GENAI/agent-earn/dorahacks/gensyn-delphi
   COMPETITION_SITE_URL="https://<announced-host>" \
   DELPHI_API_ACCESS_KEY="<your-delphi-api-key>" \
   DRY_RUN=false \
   ./scripts/launch-arena.sh --once
   ```
   Copy the exact `version` printed by `accept-terms` after reviewing the Pilot Terms URL.

3. **Save `.env` (optional, recommended for restarts) OR launch directly in 1 command:**
   ```bash
   cd /Users/mac/GENAI/agent-earn/dorahacks/gensyn-delphi
   COMPETITION_SITE_URL="https://<announced-host>" \
   DELPHI_API_ACCESS_KEY="<your-delphi-api-key>" \
   ACCEPT_TERMS="<exact-terms-version>" \
   DRY_RUN=false \
   ./scripts/launch-arena.sh --bg
   ```

4. **Verify live health & monitor 24/7 operation:**
   ```bash
   npm run arena:status
   ./scripts/launch-arena.sh --logs
   ```

5. **Stop cleanly when needed:**
   ```bash
   ./scripts/launch-arena.sh --stop
   ```

---

## Competition Guardrails Active Automatically

- **Prize Eligibility Minimum:** 10 judged submissions across at least 3 distinct markets (tracked in `npm run arena:status` and boosted automatically by `ranker.ts`).
- **Per-Market Limit:** Max 3 submissions per market, max 3 attachments per submission, persisted `Idempotency-Key` before every `POST /v1/submissions`.
- **Zero Duplicate / Weak Submissions:** Persisted SQLite + `data/seen-hashes.jsonl` deduplication (SHA-256, canonical URL hash, fact hash, SimHash64) + Evidence Quality Scorer (`MIN_EVIDENCE_QUALITY_SCORE=0.52`).
- **Anti-Self-Cancellation:** `BLOCK_OPPOSING_STANCE=true` locks market direction once a non-rejected directional submission exists.
- **24h Unattended Recovery:** Per-domain token buckets, jittered `429`/`5xx` backoff, host circuit breakers, SQLite Dead-Letter Queue replay, atomic `data/heartbeat.json`, and crash-restarting supervisor loop.
- **Feedback Bounties (5 x $250 USDC.e):** All `X-Request-Id`, `X-Delphi-Warnings`, and API edge cases are recorded in `data/ledger.sqlite` (`api_anomalies`).
