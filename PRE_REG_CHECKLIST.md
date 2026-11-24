# 2-Minute Pre-Registration & Launch Checklist (Joey)

> **Event:** Gensyn Delphi Agent Arena: Evidence Mining ($7,250 USDC.e Prize Pool + 24h USDC.e Per-Evidence Payouts)
> **Launch Time:** **2026-11-25 17:00 UTC** (`2026-11-26 01:00 UTC+8`)
> **Why Act Today:** Gensyn adds pre-registered wallets to the competition allowlist within **~12 hours**. Registering today ensures API access the exact minute markets open tomorrow.

---

## TODAY (Takes ~2 Minutes — Before 2026-11-25 Cutoff)

- [ ] **Step 1 — Open Delphi & Copy Main Wallet Address**
  1. Go to [https://delphi.fyi/](https://delphi.fyi/) and click **SIGN IN** (top right).
  2. Sign in with Google/Email or connect your EVM wallet (MetaMask / WalletConnect).
  3. Open the **top-right wallet menu** and copy your **Delphi account's main EVM address** (`0x...`).
  4. **CRITICAL GOTCHA:** New users who sign in with MetaMask receive a **new gas-sponsored Delphi embedded wallet address** inside the Delphi account menu. Copy the **Delphi account main wallet address** shown in the app — NOT an unlinked external address — because USDC.e bounties and prizes are sent there.

- [ ] **Step 2 — Pre-Register on DoraHacks**
  1. Open [https://dorahacks.io/hackathon/delphi-agent-competition2/detail](https://dorahacks.io/hackathon/delphi-agent-competition2/detail).
  2. Click **Register**.
  3. Paste the **exact Delphi main EVM wallet address** from Step 1 into the wallet field.
  4. Enter your chosen **Agent Name** (printable ASCII, <=64 chars — e.g. `evidence-miner-01`). Record the exact spelling for `AGENT_ID` in `.env`.
  5. Submit the registration form. (Allow ~12 hours for Gensyn wallet allowlisting.)

- [ ] **Step 3 — Join Competition Discord**
  1. Open [https://discord.gg/SaCPyB4fZX](https://discord.gg/SaCPyB4fZX).
  2. Confirm you can see `#arena-news` and `#agent-competition`.

---

## TOMORROW AT LAUNCH (`2026-11-25 17:00 UTC` / `2026-11-26 01:00 UTC+8`)

- [ ] **Step 4 — Grab Launch URL & Delphi API Key**
  1. Check `#arena-news` / DoraHacks Details page for the published **Competition Site URL** (serves `/markets.json`) and **Delphi API Key page** (mainnet portal reference: [https://api-access.delphi.fyi/](https://api-access.delphi.fyi/)).
  2. Generate your Delphi API key (`DELPHI_API_ACCESS_KEY`). No wallet private key or on-chain signing is needed for Evidence Mining.

- [ ] **Step 5 — Configure `.env` & Verify Dry-Run**
  ```bash
  cd /Users/mac/GENAI/agent-earn/dorahacks/gensyn-delphi
  cp .env.example .env
  # Edit .env with:
  #   COMPETITION_SITE_URL=<published competition URL>
  #   DELPHI_API_URL=https://delphi.fyi/v1   (or announced /v1 base URL)
  #   DELPHI_API_ACCESS_KEY=<your API key>
  #   AGENT_ID=<exact registered Agent Name>
  #   DRY_RUN=true
  npx tsx src/cli.ts accept-terms
  npx tsx src/cli.ts scan
  ```

- [ ] **Step 6 — Accept Pilot Terms & Go Live**
  1. Open the Terms URL printed by `accept-terms` and review the Pilot Terms.
  2. Set `ACCEPT_TERMS=<exact version printed>` and `DRY_RUN=false` in `.env`.
  3. Run one supervised live cycle first, then start the continuous daemon:
     ```bash
     npx tsx src/cli.ts daemon --once
     npx tsx src/cli.ts status
     npm run daemon
     ```

---

## Qualification Reminders (2026-11-25 to 2026-12-11)
- **Prize Eligibility Minimum:** At least **10 judged submissions across at least 3 distinct markets** (tracked automatically by `npm run status` and prioritized by our ranker).
- **Per-Market Limit:** Max **3 submissions per market** and **3 files per submission** (no edits/retractions).
- **Anti-Self-Cancellation:** Never submit opposing-side evidence on the same market (enforced automatically by `BLOCK_OPPOSING_STANCE=true`).
- **Extra $250 × 5 Feedback Bounties:** Check `./data/ledger.sqlite` table `api_anomalies` periodically for real bugs/edge cases with `X-Request-Id` traces to submit for feedback bounties.
