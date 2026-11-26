#!/usr/bin/env node
/**
 * Zero-token 60-second Wave-2 / Wave-3 New-Market Sniper Watcher for Gensyn Delphi.
 * Polls https://competition.delphi.fyi/markets.json every 60s.
 * On detecting ANY new market address not in data/known-markets.json, updates the snapshot
 * and sends an immediate Herdr alert (`hc send t21`) so our full Grok + Hydrogen squad
 * launches a Minute-1 first-mover strike before the 936-bot field reacts.
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const FEED_URL = process.env.COMPETITION_SITE_URL
  ? `${process.env.COMPETITION_SITE_URL.replace(/\/+$/, "")}/markets.json`
  : "https://competition.delphi.fyi/markets.json";
const INTERVAL_MS = Number(process.env.WATCH_INTERVAL_MS || 60_000);
const DATA_DIR = path.resolve(process.cwd(), "data");
const KNOWN_FILE = path.join(DATA_DIR, "known-markets.json");
const TARGET_TERMINAL = process.env.ALERT_TERMINAL || "t21";

fs.mkdirSync(DATA_DIR, { recursive: true });

function loadKnown() {
  if (!fs.existsSync(KNOWN_FILE)) return null;
  try {
    return new Set(JSON.parse(fs.readFileSync(KNOWN_FILE, "utf8")).map((a) => String(a).toLowerCase()));
  } catch {
    return null;
  }
}

function saveKnown(addresses) {
  const tmp = `${KNOWN_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify([...addresses], null, 2));
  fs.renameSync(tmp, KNOWN_FILE);
}

async function tick() {
  try {
    const res = await fetch(FEED_URL, { headers: { "User-Agent": "delphi-wave-sniper/1.0" } });
    if (!res.ok) {
      console.error(`[${new Date().toISOString()}] Feed HTTP ${res.status}`);
      return;
    }
    const markets = await res.json();
    if (!Array.isArray(markets)) return;

    const currentAddrs = new Set(markets.map((m) => String(m.address || "").toLowerCase()).filter(Boolean));
    let known = loadKnown();
    if (!known) {
      saveKnown(currentAddrs);
      console.log(`[${new Date().toISOString()}] Seeded ${currentAddrs.size} known markets.`);
      return;
    }

    const newlyAdded = markets.filter((m) => m.address && !known.has(String(m.address).toLowerCase()));
    if (newlyAdded.length > 0) {
      for (const m of newlyAdded) known.add(String(m.address).toLowerCase());
      saveKnown(known);
      const boardPath = "/Users/mac/GENAI/agent-earn/shared/grok-redteam/live_board_latest.json";
      fs.writeFileSync(boardPath, JSON.stringify(markets, null, 2));
      const summary = newlyAdded
        .slice(0, 12)
        .map((m, i) => `${i + 1}. [${m.category}|W${m.wave}|YES=${Number(m.odds?.yes ?? 0.5).toFixed(2)}] ${m.address} :: ${m.question}`)
        .join("\n");
      const msg = `🚨 DELPHI NEW WAVE ALERT: ${newlyAdded.length} BRAND-NEW MARKET(S) DETECTED LIVE AT ${new Date().toISOString()}! LAUNCH FULL GROK + HYDROGEN MINUTE-1 FIRST-MOVER STRIKE NOW!\n${summary}`;
      console.log(msg);
      try {
        execFileSync("hc", ["send", TARGET_TERMINAL, msg], { timeout: 10_000, stdio: "ignore" });
      } catch (err) {
        console.error(`[${new Date().toISOString()}] hc send failed:`, err?.message || err);
      }
    }
  } catch (err) {
    console.error(`[${new Date().toISOString()}] Poll error:`, err?.message || err);
  }
}

console.log(`[${new Date().toISOString()}] Starting 60s Delphi Wave Sniper (${FEED_URL}) -> alert ${TARGET_TERMINAL}`);
await tick();
setInterval(tick, INTERVAL_MS);
