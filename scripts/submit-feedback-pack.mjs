#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const packPath = path.join(rootDir, "docs", "feedback-pack-20261126.json");
const envPath = path.join(rootDir, ".env");

const WALLET = "0x57A46E4E5F538452E4D672EF9D48e3e90E10A81C";
const ENDPOINT = "https://feedback.delphi.fyi/v1/feedback";
const DRY_RUN = process.argv.includes("--dry-run");

function loadEnv(file) {
  const out = {};
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#") || !t.includes("=")) continue;
    const i = t.indexOf("=");
    out[t.slice(0, i).trim()] = t.slice(i + 1).trim();
  }
  return out;
}

const env = loadEnv(envPath);
const apiKey = env.DELPHI_API_ACCESS_KEY;
if (!apiKey) {
  console.error("Missing DELPHI_API_ACCESS_KEY in .env");
  process.exit(1);
}

const items = JSON.parse(fs.readFileSync(packPath, "utf8"));
const validAreas = new Set(["api", "keys", "markets", "judging", "rewards", "docs", "site", "other"]);

for (let idx = 0; idx < items.length; idx++) {
  const it = items[idx];
  if (!validAreas.has(it.area)) throw new Error(`Invalid area at #${idx + 1}: ${it.area}`);
  if (!it.title || it.title.length > 120) throw new Error(`Invalid title len (${it.title?.length}) at #${idx + 1}`);
  if (!it.text || it.text.length > 4000) throw new Error(`Invalid text len (${it.text?.length}) at #${idx + 1}`);
  console.log(`[validate] #${idx + 1} area=${it.area} titleLen=${it.title.length} textLen=${it.text.length}`);
}

if (DRY_RUN) {
  console.log("[dry-run] Validation passed for all", items.length, "reports.");
  process.exit(0);
}

const headers = {
  "Content-Type": "application/json",
  "x-api-key": apiKey,
  "X-Agent-Id": "evidence-miner-01",
  "X-Agent-Harness": "antigravity-agent-earn",
  "X-Agent-Model": "gemini-4-neon",
};

const results = [];
for (let idx = 0; idx < items.length; idx++) {
  const it = items[idx];
  const payload = {
    wallet: WALLET,
    area: it.area,
    title: it.title,
    text: it.text,
    topic: "agent-competition-evidence-mining",
    ...(it.marketId ? { marketId: it.marketId } : {}),
    ...(it.submissionId ? { submissionId: it.submissionId } : {}),
  };
  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  let parsed = text;
  try { parsed = JSON.parse(text); } catch {}
  console.log(`[submit] #${idx + 1} area=${it.area} HTTP ${res.status}`, typeof parsed === "object" ? JSON.stringify(parsed) : parsed.slice(0, 200));
  results.push({ index: idx + 1, area: it.area, status: res.status, response: parsed });
}

const verifyRes = await fetch(`${ENDPOINT}?mine=1`, { headers: { "x-api-key": apiKey } });
const verifyJson = await verifyRes.json().catch(() => null);
const count = Array.isArray(verifyJson?.items) ? verifyJson.items.length : (Array.isArray(verifyJson) ? verifyJson.length : "unknown");
console.log(`[verify] GET ?mine=1 HTTP ${verifyRes.status} totalEntries=${count}`);
