import crypto from "node:crypto";
import type {
  CompetitionMarket,
  ExtractedMetric,
  RawHarvestedSource,
  SeenEvidenceHashRecord,
  VerifiedSource,
} from "../types.js";
import { ResilientHttpClient } from "../client/rate-limiter.js";
import {
  canonicalizeUrl,
  verifyAndFetchSource,
  type PrefetchedResponse,
} from "./verifier.js";
import { rankVerifiedSourcesByQuality } from "./quality-scorer.js";

const QUESTION_STOPWORDS = new Set([
  "will", "does", "what", "when", "where", "which", "whose", "whom", "have",
  "has", "had", "been", "being", "than", "then", "that", "this", "these",
  "those", "with", "from", "into", "over", "under", "before", "after", "during",
  "between", "above", "below", "more", "less", "most", "least", "finish",
  "higher", "lower", "reach", "exceed", "close", "open", "year", "month",
  "week", "date", "time", "market", "question", "price", "value", "total",
  "percent", "rate", "level", "index", "announce", "launch", "release",
  "end", "by", "in", "on", "of", "to", "for", "at", "the", "and", "stay",
  "remain", "trade", "latest", "official", "feed",
]);

export type MarketDomain =
  | "macro"
  | "crypto"
  | "tech_ai"
  | "corporate_filing"
  | "politics"
  | "general";

export function extractQuestionKeywords(market: CompetitionMarket): string[] {
  const combined = [
    market.question,
    market.resolutionCriteria ?? "",
    market.description ?? "",
  ].join(" ");
  const tokens = combined
    .replace(/[^A-Za-z0-9.%$-]+/g, " ")
    .split(/\s+/)
    .map((t) => t.replace(/^[.%$-]+|[.%$-]+$/g, ""))
    .filter((t) => t.length >= 2 && !QUESTION_STOPWORDS.has(t.toLowerCase()));

  const unique: string[] = [];
  const seen = new Set<string>();
  for (const t of tokens) {
    const low = t.toLowerCase();
    if (!seen.has(low)) {
      seen.add(low);
      unique.push(t);
    }
  }
  return unique.slice(0, 14);
}

export function classifyMarketDomain(market: CompetitionMarket): MarketDomain {
  const text = `${market.category} ${market.question} ${market.description ?? ""}`.toLowerCase();
  if (
    /\b(economics|finance|macro|fed|fomc|federal reserve|federal funds|fedfunds|cpi|inflation|unemployment|gdp|treasury|public debt|national debt|yield curve|10-year|2-year|interest rate|central bank|monetary|ecb|bls|payroll|pce|recession|basis points|bps|sofr|fred)\b/.test(
      text,
    )
  ) {
    return "macro";
  }
  if (
    /\b(bitcoin|btc|ethereum|eth|solana|sol|defi|tvl|stablecoin|usdc|usdt|usde|dai|polymarket|binance|hyperliquid|coingecko|token|blockchain|crypto|web3|on-chain|chain|aave|uniswap|lido|steth|eigenlayer|pendle|morpho|ethena|gensyn)\b/.test(
      text,
    )
  ) {
    return "crypto";
  }
  if (
    /\b(sec|ipo|10-k|8-k|s-1|etf|filing|merger|acquisition|earnings|revenue|nasdaq|nyse|kalshi|anthropic|openai|nvidia|tesla|apple|microsoft)\b/.test(
      text,
    )
  ) {
    return "corporate_filing";
  }
  if (
    /\b(ai|llm|model|benchmark|arxiv|paper|github|sdk|open source|gpt|claude|gemini|llama|transformer|chip|gpu|compute|quantum)\b/.test(
      text,
    )
  ) {
    return "tech_ai";
  }
  if (
    /\b(election|senate|congress|bill|president|governor|parliament|court|supreme|tariff|treaty|sanction|regulation|law)\b/.test(
      text,
    )
  ) {
    return "politics";
  }
  return "general";
}

export interface HarvestContext {
  market: CompetitionMarket;
  keywords: string[];
  domain: MarketDomain;
  userAgent: string;
  timeoutMs: number;
  fetchCached: (
    url: string,
    opts?: {
      method?: "GET" | "POST";
      body?: string;
      headers?: Record<string, string>;
      timeoutMs?: number;
    },
  ) => Promise<PrefetchedResponse | null>;
}

export interface PublicSourceAdapter {
  readonly name: string;
  supports(ctx: HarvestContext): boolean;
  discover(ctx: HarvestContext): Promise<RawHarvestedSource[]>;
}

function cacheKey(method: string, url: string, body?: string): string {
  let canon = url;
  try {
    canon = canonicalizeUrl(url);
  } catch {
    // keep raw url
  }
  const bodyHash = body
    ? crypto.createHash("sha256").update(body).digest("hex").slice(0, 12)
    : "";
  return `${method.toUpperCase()}:${canon}:${bodyHash}`;
}

function decodeText(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

function formatSignedDelta(delta: number, suffix = "", digits = 2): string {
  const sign = delta >= 0 ? "+" : "";
  return `${sign}${delta.toFixed(digits)}${suffix}`;
}

/** 1. Declared Market Data Sources (exact settlement sources Delphi uses). */
export class MarketDataSourcesAdapter implements PublicSourceAdapter {
  readonly name = "market-data-sources";
  supports(ctx: HarvestContext): boolean {
    return ctx.market.dataSources.some((s) => /^https?:\/\//i.test(s.trim()));
  }
  async discover(ctx: HarvestContext): Promise<RawHarvestedSource[]> {
    const urls = ctx.market.dataSources
      .map((s) => s.trim())
      .filter((s) => /^https?:\/\//i.test(s));
    return urls.slice(0, 4).map((url) => ({
      url,
      title: `Declared market data source (${new URL(url).hostname})`,
      sourceCategory: "market_data_source",
      publishedAt: null,
      authorityScore: 0.98,
    }));
  }
}

/** 2. Federal Reserve / FRED Macro Public CSV + Federal Reserve Press Releases RSS. */
export class FredMacroAdapter implements PublicSourceAdapter {
  readonly name = "fred-macro";
  supports(ctx: HarvestContext): boolean {
    return ctx.domain === "macro";
  }

  async discover(ctx: HarvestContext): Promise<RawHarvestedSource[]> {
    const q = ctx.market.question.toLowerCase();
    const seriesList: Array<{ id: string; label: string; unit: string }> = [];

    if (/cpi|inflation/.test(q)) {
      seriesList.push({ id: "CPIAUCSL", label: "US CPI All Urban Consumers", unit: "index" });
    }
    if (/pce/.test(q)) {
      seriesList.push({ id: "PCEPI", label: "US PCE Price Index", unit: "index" });
    }
    if (/sofr/.test(q)) {
      seriesList.push({ id: "SOFR", label: "Secured Overnight Financing Rate", unit: "%" });
    }
    if (/fed|fomc|federal reserve|federal funds|fedfunds|interest rate|rate cut|rate hike/.test(q)) {
      seriesList.push({ id: "FEDFUNDS", label: "Effective Federal Funds Rate", unit: "%" });
    }
    if (/unemployment|jobless/.test(q)) {
      seriesList.push({ id: "UNRATE", label: "US Unemployment Rate", unit: "%" });
    }
    if (/payroll|nonfarm|jobs/.test(q)) {
      seriesList.push({ id: "PAYEMS", label: "US Total Nonfarm Payrolls", unit: "thousands" });
    }
    if (/10-year|10y|treasury yield|yield curve/.test(q)) {
      seriesList.push({ id: "DGS10", label: "10-Year US Treasury Constant Maturity Yield", unit: "%" });
    }
    if (/2-year|2y|spread|inversion/.test(q)) {
      seriesList.push({ id: "DGS2", label: "2-Year US Treasury Constant Maturity Yield", unit: "%" });
      seriesList.push({ id: "T10Y2Y", label: "10-Year Minus 2-Year Treasury Spread", unit: "%" });
    }
    if (/gdp|recession/.test(q)) {
      seriesList.push({ id: "GDP", label: "US Gross Domestic Product", unit: "Billions USD" });
    }
    if (seriesList.length === 0 && !/public debt|national debt|debt to the penny/.test(q)) {
      seriesList.push({ id: "FEDFUNDS", label: "Effective Federal Funds Rate", unit: "%" });
    }

    const out: RawHarvestedSource[] = [];
    const results = await Promise.all(
      seriesList.slice(0, 2).map(async (s) => {
        const url = `https://fred.stlouisfed.org/graph/fredgraph.csv?id=${encodeURIComponent(s.id)}`;
        const csvSummary = await fetchFredLatestObservation(url, s.label, s.unit, ctx);
        if (!csvSummary) return null;
        return {
          url,
          title: `FRED Official Series ${s.id}: ${s.label}`,
          sourceCategory: "central_bank_macro" as const,
          publishedAt: csvSummary.observedAtUtc,
          rawText: csvSummary.summaryText,
          structuredMetrics: csvSummary.metrics,
          authorityScore: 0.97,
        };
      }),
    );
    for (const r of results) {
      if (r) out.push(r);
    }

    // Federal Reserve official monetary policy press releases RSS
    if (/fed|fomc|federal reserve|interest rate|rate cut|rate hike/.test(q)) {
      const rssItems = await fetchRssMatches(
        "https://www.federalreserve.gov/feeds/press_monetary.xml",
        ctx,
        "central_bank_macro",
        2,
      );
      out.push(...rssItems);
    }

    return out;
  }
}

async function fetchFredLatestObservation(
  url: string,
  label: string,
  unit: string,
  ctx: HarvestContext,
): Promise<{
  latestDate: string;
  observedAtUtc: string;
  summaryText: string;
  metrics: ExtractedMetric[];
} | null> {
  const res = await ctx.fetchCached(url);
  if (!res) return null;
  const text = decodeText(res.bytes);
  const lines = text
    .trim()
    .split(/\r?\n/)
    .filter((l) => l && !l.endsWith(",."));
  if (lines.length < 2) return null;

  const last = lines[lines.length - 1]!.split(",");
  const prev = lines.length >= 3 ? lines[lines.length - 2]!.split(",") : null;
  const latestDate = (last[0] ?? "").trim();
  const latestVal = (last[1] ?? "").trim();
  const prevDate = prev ? (prev[0] ?? "").trim() : null;
  const prevVal = prev ? (prev[1] ?? "").trim() : null;
  const num = Number(latestVal);
  const prevNum = prevVal !== null ? Number(prevVal) : NaN;
  if (!Number.isFinite(num)) return null;

  const delta = Number.isFinite(prevNum)
    ? Math.round((num - prevNum) * 10_000) / 10_000
    : undefined;
  const deltaPercent =
    Number.isFinite(prevNum) && prevNum !== 0
      ? Math.round(((num - prevNum) / Math.abs(prevNum)) * 10_000) / 100
      : undefined;
  const observedAtUtc = /^\d{4}-\d{2}-\d{2}$/.test(latestDate)
    ? `${latestDate}T00:00:00Z`
    : new Date().toISOString();

  const deltaText =
    delta !== undefined && prevDate
      ? ` (delta ${formatSignedDelta(delta, unit === "%" ? "pp" : ` ${unit}`)} / ${deltaPercent !== undefined ? formatSignedDelta(deltaPercent, "%") : "n/a"} vs ${prevVal} on ${prevDate})`
      : "";

  const summaryText = `Official FRED series ${label} recorded ${latestVal}${unit === "%" ? "%" : ` ${unit}`} at ${observedAtUtc}${deltaText}.`;
  return {
    latestDate,
    observedAtUtc,
    summaryText,
    metrics: [
      {
        label,
        value: unit === "%" ? `${latestVal}%` : `${latestVal} ${unit}`.trim(),
        numericValue: num,
        previousValue: Number.isFinite(prevNum) ? prevNum : undefined,
        delta,
        deltaPercent,
        unit,
        date: latestDate,
        observedAtUtc,
      },
    ],
  };
}

/**
 * Parses U.S. Treasury Daily Yield Curve Atom/XML entries (home.treasury.gov format)
 * into structured metrics with numeric deltas and exact UTC timestamps.
 */
export function parseTreasuryYieldCurveXml(xml: string): {
  observedAtUtc: string;
  summaryText: string;
  metrics: ExtractedMetric[];
} | null {
  const entries = xml.match(/<entry[\s\S]*?<\/entry>/gi) ?? [];
  if (entries.length === 0) return null;

  const parseEntry = (entry: string) => {
    const dateRaw = extractXmlTag(entry, "d:NEW_DATE");
    const y2 = Number(extractXmlTag(entry, "d:BC_2YEAR") ?? NaN);
    const y10 = Number(extractXmlTag(entry, "d:BC_10YEAR") ?? NaN);
    const y30 = Number(extractXmlTag(entry, "d:BC_30YEAR") ?? NaN);
    const dateMatch = dateRaw?.match(/^(\d{4}-\d{2}-\d{2})/);
    const isoDate = dateMatch ? dateMatch[1]! : null;
    return { isoDate, y2, y10, y30 };
  };

  const parsed = entries.map(parseEntry).filter((e) => e.isoDate && Number.isFinite(e.y10));
  if (parsed.length === 0) return null;
  parsed.sort((a, b) => a.isoDate!.localeCompare(b.isoDate!));

  const latest = parsed[parsed.length - 1]!;
  const prev = parsed.length >= 2 ? parsed[parsed.length - 2]! : null;
  const observedAtUtc = `${latest.isoDate}T00:00:00Z`;
  const delta10 = prev && Number.isFinite(prev.y10) ? latest.y10 - prev.y10 : undefined;
  const delta2 =
    prev && Number.isFinite(prev.y2) && Number.isFinite(latest.y2)
      ? latest.y2 - prev.y2
      : undefined;

  const metrics: ExtractedMetric[] = [
    {
      label: "10-Year US Treasury Yield",
      value: `${latest.y10.toFixed(2)}%`,
      numericValue: latest.y10,
      previousValue: prev?.y10,
      delta: delta10 !== undefined ? Math.round(delta10 * 10_000) / 10_000 : undefined,
      deltaPercent:
        delta10 !== undefined && prev && prev.y10 !== 0
          ? Math.round((delta10 / prev.y10) * 10_000) / 100
          : undefined,
      unit: "%",
      date: latest.isoDate!,
      observedAtUtc,
    },
  ];

  if (Number.isFinite(latest.y2)) {
    metrics.push({
      label: "2-Year US Treasury Yield",
      value: `${latest.y2.toFixed(2)}%`,
      numericValue: latest.y2,
      previousValue: Number.isFinite(prev?.y2 ?? NaN) ? prev!.y2 : undefined,
      delta: delta2 !== undefined ? Math.round(delta2 * 10_000) / 10_000 : undefined,
      unit: "%",
      date: latest.isoDate!,
      observedAtUtc,
    });
  }

  const deltaStr =
    delta10 !== undefined
      ? ` (${formatSignedDelta(delta10 * 100, " bps", 1)} vs prior trading day ${prev!.isoDate})`
      : "";
  const y2Str = Number.isFinite(latest.y2) ? `, 2Y at ${latest.y2.toFixed(2)}%` : "";
  const summaryText = `U.S. Treasury Daily Yield Curve XML at ${observedAtUtc}: 10Y yield ${latest.y10.toFixed(2)}%${deltaStr}${y2Str}.`;

  return { observedAtUtc, summaryText, metrics };
}

/** 3. U.S. Treasury Official Fiscal Data JSON (Debt to the Penny, Avg Interest Rates) + Yield Curve. */
export class UsTreasuryAdapter implements PublicSourceAdapter {
  readonly name = "us-treasury";
  supports(ctx: HarvestContext): boolean {
    const q = ctx.market.question.toLowerCase();
    return (
      ctx.domain === "macro" &&
      /\b(treasury|public debt|national debt|debt|fiscal|deficit|yield|t-bill|treasury bill|treasury note|bond|10-year|2-year)\b/.test(
        q,
      )
    );
  }

  async discover(ctx: HarvestContext): Promise<RawHarvestedSource[]> {
    const q = ctx.market.question.toLowerCase();
    const out: RawHarvestedSource[] = [];

    if (/\b(debt|deficit|fiscal|trillion|penny)\b/.test(q)) {
      const debtUrl =
        "https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v2/accounting/od/debt_to_penny?sort=-record_date&page[size]=5";
      const debtRes = await ctx.fetchCached(debtUrl);
      if (debtRes) {
        try {
          const json = JSON.parse(decodeText(debtRes.bytes)) as {
            data?: Array<{
              record_date?: string;
              tot_pub_debt_out_amt?: string;
              debt_held_public_amt?: string;
              intragov_hold_amt?: string;
            }>;
          };
          const rows = json.data ?? [];
          if (rows.length > 0) {
            const latest = rows[0]!;
            const prev = rows[1];
            const totalDebt = Number(latest.tot_pub_debt_out_amt);
            const prevDebt = prev ? Number(prev.tot_pub_debt_out_amt) : NaN;
            const recDate = latest.record_date ?? new Date().toISOString().slice(0, 10);
            const observedAtUtc = `${recDate}T00:00:00Z`;
            if (Number.isFinite(totalDebt) && totalDebt > 0) {
              const debtTrillions = totalDebt / 1e12;
              const deltaUsd = Number.isFinite(prevDebt) ? totalDebt - prevDebt : undefined;
              const deltaBillions =
                deltaUsd !== undefined ? deltaUsd / 1e9 : undefined;
              const deltaPct =
                deltaUsd !== undefined && prevDebt > 0
                  ? Math.round((deltaUsd / prevDebt) * 100_000) / 1000
                  : undefined;
              const deltaDesc =
                deltaBillions !== undefined && prev?.record_date
                  ? ` (${formatSignedDelta(deltaBillions, "B USD", 2)} / ${deltaPct !== undefined ? formatSignedDelta(deltaPct, "%", 3) : "n/a"} vs ${prev.record_date})`
                  : "";
              out.push({
                url: debtUrl,
                title: "U.S. Treasury Fiscal Data: Debt to the Penny",
                sourceCategory: "treasury_fiscal",
                publishedAt: observedAtUtc,
                rawText: `U.S. Treasury Debt to the Penny recorded total public debt outstanding of $${debtTrillions.toFixed(3)} trillion ($${Math.round(totalDebt).toLocaleString("en-US")}) at ${observedAtUtc}${deltaDesc}.`,
                structuredMetrics: [
                  {
                    label: "Total US Public Debt Outstanding",
                    value: `$${debtTrillions.toFixed(3)} trillion`,
                    numericValue: totalDebt,
                    previousValue: Number.isFinite(prevDebt) ? prevDebt : undefined,
                    delta: deltaUsd,
                    deltaPercent: deltaPct,
                    unit: "USD",
                    date: recDate,
                    observedAtUtc,
                  },
                ],
                authorityScore: 0.98,
              });
            }
          }
        } catch {
          // Malformed JSON ignored safely
        }
      }
    }

    if (/\b(treasury|yield|interest rate|t-bill|bill|note|bond|10-year|2-year)\b/.test(q)) {
      const ratesUrl =
        "https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v2/accounting/od/avg_interest_rates?sort=-record_date&page[size]=12";
      const ratesRes = await ctx.fetchCached(ratesUrl);
      if (ratesRes) {
        try {
          const json = JSON.parse(decodeText(ratesRes.bytes)) as {
            data?: Array<{
              record_date?: string;
              security_desc?: string;
              avg_interest_rate_amt?: string;
            }>;
          };
          const rows = json.data ?? [];
          const bills = rows.find((r) => /treasury bills/i.test(r.security_desc ?? ""));
          const notes = rows.find((r) => /treasury notes/i.test(r.security_desc ?? ""));
          const target = /bill/i.test(q) ? bills ?? notes : notes ?? bills;
          if (target?.avg_interest_rate_amt && target.record_date) {
            const rate = Number(target.avg_interest_rate_amt);
            const observedAtUtc = `${target.record_date}T00:00:00Z`;
            if (Number.isFinite(rate)) {
              out.push({
                url: ratesUrl,
                title: `U.S. Treasury Average Interest Rates (${target.security_desc})`,
                sourceCategory: "treasury_fiscal",
                publishedAt: observedAtUtc,
                rawText: `U.S. Treasury Fiscal Data reports average interest rate on ${target.security_desc} at ${rate.toFixed(3)}% as of ${observedAtUtc}.`,
                structuredMetrics: [
                  {
                    label: `US ${target.security_desc} Avg Interest Rate`,
                    value: `${rate.toFixed(3)}%`,
                    numericValue: rate,
                    unit: "%",
                    date: target.record_date,
                    observedAtUtc,
                  },
                ],
                authorityScore: 0.97,
              });
            }
          }
        } catch {
          // Malformed JSON ignored safely
        }
      }
    }

    return out;
  }
}

const FLAGSHIP_YIELD_POOLS: Array<{
  pattern: RegExp;
  poolId: string;
  label: string;
}> = [
  {
    pattern: /\b(lido|steth|staking yield|eth staking)\b/i,
    poolId: "747c1d2a-c668-4682-b9f9-296708a3dd90",
    label: "Lido stETH Staking APY",
  },
];

/** 4. DeFiLlama Public APIs: Chain TVL, Protocol TVL, Stablecoins Supply, and DeFi Yields. */
export class DefiLlamaCryptoAdapter implements PublicSourceAdapter {
  readonly name = "defillama-crypto";
  supports(ctx: HarvestContext): boolean {
    return ctx.domain === "crypto";
  }

  async discover(ctx: HarvestContext): Promise<RawHarvestedSource[]> {
    const q = ctx.market.question.toLowerCase();
    const out: RawHarvestedSource[] = [];

    // 4a. Chain TVL with 24h & 7d deltas
    const chainMap: Array<{ pattern: RegExp; slug: string; name: string }> = [
      { pattern: /\bethereum\b|\beth\b/, slug: "Ethereum", name: "Ethereum" },
      { pattern: /\bsolana\b|\bsol\b/, slug: "Solana", name: "Solana" },
      { pattern: /\bbase\b/, slug: "Base", name: "Base" },
      { pattern: /\barbitrum\b|\barb\b/, slug: "Arbitrum", name: "Arbitrum" },
      { pattern: /\boptimism\b|\bop\b/, slug: "Optimism", name: "Optimism" },
      { pattern: /\bsui\b/, slug: "Sui", name: "Sui" },
      { pattern: /\bavalanche\b|\bavax\b/, slug: "Avalanche", name: "Avalanche" },
      { pattern: /\bbitcoin\b|\bbtc\b/, slug: "Bitcoin", name: "Bitcoin" },
    ];
    if (/\btvl\b|defi|total value locked|chain/.test(q)) {
      for (const c of chainMap) {
        if (c.pattern.test(q)) {
          const url = `https://api.llama.fi/v2/historicalChainTvl/${encodeURIComponent(c.slug)}`;
          const tvlInfo = await fetchDefiLlamaChainTvl(url, c.name, ctx);
          if (tvlInfo) {
            out.push({
              url,
              title: `DeFiLlama Historical Chain TVL: ${c.name}`,
              sourceCategory: "onchain_protocol",
              publishedAt: tvlInfo.observedAtUtc,
              rawText: tvlInfo.summary,
              structuredMetrics: tvlInfo.metrics,
              authorityScore: 0.92,
            });
          }
          break;
        }
      }
    }

    // 4b. Protocol-specific TVL (tiny fast endpoint: api.llama.fi/tvl/<slug>)
    const protocolMap: Array<{ pattern: RegExp; slug: string; name: string }> = [
      { pattern: /\baave\b/, slug: "aave", name: "Aave" },
      { pattern: /\blido\b|\bsteth\b/, slug: "lido", name: "Lido" },
      { pattern: /\buniswap\b/, slug: "uniswap", name: "Uniswap" },
      { pattern: /\beigenlayer\b/, slug: "eigenlayer", name: "EigenLayer" },
      { pattern: /\bpendle\b/, slug: "pendle", name: "Pendle" },
      { pattern: /\bethena\b|\busde\b/, slug: "ethena", name: "Ethena" },
      { pattern: /\bmorpho\b/, slug: "morpho", name: "Morpho" },
      { pattern: /\bmakerdao\b|\bsky\b/, slug: "sky", name: "Sky" },
      { pattern: /\bcompound\b/, slug: "compound-finance", name: "Compound" },
      { pattern: /\bcurve\b/, slug: "curve-dex", name: "Curve" },
      { pattern: /\bhyperliquid\b/, slug: "hyperliquid", name: "Hyperliquid" },
    ];
    for (const p of protocolMap) {
      if (p.pattern.test(q)) {
        const url = `https://api.llama.fi/tvl/${encodeURIComponent(p.slug)}`;
        const res = await ctx.fetchCached(url);
        if (res) {
          const tvlNum = Number(decodeText(res.bytes).trim());
          if (Number.isFinite(tvlNum) && tvlNum > 0) {
            const observedAtUtc = new Date().toISOString();
            const tvlBillions = tvlNum / 1e9;
            out.push({
              url,
              title: `DeFiLlama Protocol TVL: ${p.name}`,
              sourceCategory: "onchain_protocol",
              publishedAt: observedAtUtc,
              rawText: `DeFiLlama reports ${p.name} protocol TVL at $${tvlBillions.toFixed(2)} billion ($${Math.round(tvlNum).toLocaleString("en-US")}) at ${observedAtUtc}.`,
              structuredMetrics: [
                {
                  label: `${p.name} Protocol TVL`,
                  value: `$${tvlBillions.toFixed(2)} billion`,
                  numericValue: tvlNum,
                  unit: "USD",
                  date: observedAtUtc.slice(0, 10),
                  observedAtUtc,
                },
              ],
              authorityScore: 0.92,
            });
          }
        }
        break;
      }
    }

    // 4c. Stablecoins Circulating Supply & Peg Deltas
    if (/stablecoin|usdc|usdt|usde|dai|pyusd|tether|supply/.test(q)) {
      const url = "https://stablecoins.llama.fi/stablecoins?includePrices=true";
      const stableInfo = await fetchDefiLlamaStablecoins(url, q, ctx);
      if (stableInfo) {
        out.push({
          url,
          title: stableInfo.title,
          sourceCategory: "onchain_protocol",
          publishedAt: stableInfo.observedAtUtc,
          rawText: stableInfo.summary,
          structuredMetrics: stableInfo.metrics,
          authorityScore: 0.92,
        });
      }
    }

    // 4d. DeFiLlama Yields Chart (APY + TVL + 24h/7d delta)
    if (/\b(apy|apr|yield|staking|steth|lido)\b/.test(q)) {
      for (const pool of FLAGSHIP_YIELD_POOLS) {
        if (pool.pattern.test(q)) {
          const url = `https://yields.llama.fi/chart/${pool.poolId}`;
          const yieldInfo = await fetchDefiLlamaYieldChart(url, pool.label, ctx);
          if (yieldInfo) {
            out.push({
              url,
              title: `DeFiLlama Yields: ${pool.label}`,
              sourceCategory: "onchain_protocol",
              publishedAt: yieldInfo.observedAtUtc,
              rawText: yieldInfo.summary,
              structuredMetrics: yieldInfo.metrics,
              authorityScore: 0.91,
            });
          }
          break;
        }
      }
    }

    return out.slice(0, 3);
  }
}

async function fetchDefiLlamaChainTvl(
  url: string,
  chainName: string,
  ctx: HarvestContext,
): Promise<{
  observedAtUtc: string;
  summary: string;
  metrics: ExtractedMetric[];
} | null> {
  const res = await ctx.fetchCached(url);
  if (!res) return null;
  try {
    const data = JSON.parse(decodeText(res.bytes)) as Array<{ date: number; tvl: number }>;
    if (!Array.isArray(data) || data.length === 0) return null;
    const latest = data[data.length - 1]!;
    if (!Number.isFinite(latest.tvl)) return null;
    const prev1d = data.length >= 2 ? data[data.length - 2]! : null;
    const prev7d = data.length >= 8 ? data[data.length - 8]! : null;
    const observedAtUtc = new Date(latest.date * 1000).toISOString();
    const isoDate = observedAtUtc.slice(0, 10);
    const tvlBillions = latest.tvl / 1e9;
    const delta1d = prev1d && Number.isFinite(prev1d.tvl) ? latest.tvl - prev1d.tvl : undefined;
    const delta1dPct =
      delta1d !== undefined && prev1d && prev1d.tvl > 0
        ? Math.round((delta1d / prev1d.tvl) * 10_000) / 100
        : undefined;
    const delta7dPct =
      prev7d && prev7d.tvl > 0
        ? Math.round(((latest.tvl - prev7d.tvl) / prev7d.tvl) * 10_000) / 100
        : undefined;

    const deltaDesc =
      delta1d !== undefined && delta1dPct !== undefined
        ? ` (24h delta ${formatSignedDelta(delta1d / 1e9, "B", 2)} / ${formatSignedDelta(delta1dPct, "%", 2)}${delta7dPct !== undefined ? `, 7d ${formatSignedDelta(delta7dPct, "%", 2)}` : ""})`
        : "";

    return {
      observedAtUtc,
      summary: `DeFiLlama reports ${chainName} chain TVL at $${tvlBillions.toFixed(2)} billion ($${Math.round(latest.tvl).toLocaleString("en-US")}) at ${observedAtUtc}${deltaDesc}.`,
      metrics: [
        {
          label: `${chainName} TVL`,
          value: `$${tvlBillions.toFixed(2)} billion`,
          numericValue: latest.tvl,
          previousValue: prev1d?.tvl,
          delta: delta1d,
          deltaPercent: delta1dPct,
          unit: "USD",
          date: isoDate,
          observedAtUtc,
        },
      ],
    };
  } catch {
    return null;
  }
}

async function fetchDefiLlamaStablecoins(
  url: string,
  questionLower: string,
  ctx: HarvestContext,
): Promise<{
  title: string;
  observedAtUtc: string;
  summary: string;
  metrics: ExtractedMetric[];
} | null> {
  const res = await ctx.fetchCached(url);
  if (!res) return null;
  try {
    const data = JSON.parse(decodeText(res.bytes)) as {
      peggedAssets?: Array<{
        name?: string;
        symbol?: string;
        pegType?: string;
        price?: number | null;
        circulating?: { peggedUSD?: number };
        circulatingPrevDay?: { peggedUSD?: number };
        circulatingPrevWeek?: { peggedUSD?: number };
      }>;
    };
    const assets = (data.peggedAssets ?? []).filter(
      (a) => a.pegType === "peggedUSD" && Number.isFinite(a.circulating?.peggedUSD ?? NaN),
    );
    if (assets.length === 0) return null;

    const observedAtUtc = new Date().toISOString();
    const isoDate = observedAtUtc.slice(0, 10);

    // Check if question targets a specific stablecoin symbol
    const specificSymbols = ["USDT", "USDC", "USDE", "DAI", "PYUSD", "FDUSD"];
    const matchedSym = specificSymbols.find((s) =>
      new RegExp(`\\b${s.toLowerCase()}\\b`).test(questionLower),
    );

    if (matchedSym && !/\btotal\b.*\bstablecoin/.test(questionLower)) {
      const asset = assets.find((a) => (a.symbol ?? "").toUpperCase() === matchedSym);
      if (asset && asset.circulating?.peggedUSD) {
        const cur = asset.circulating.peggedUSD;
        const prevDay = asset.circulatingPrevDay?.peggedUSD;
        const delta = prevDay !== undefined ? cur - prevDay : undefined;
        const deltaPct =
          delta !== undefined && prevDay && prevDay > 0
            ? Math.round((delta / prevDay) * 10_000) / 100
            : undefined;
        const pegStr =
          typeof asset.price === "number" && Number.isFinite(asset.price)
            ? `, peg price $${asset.price.toFixed(4)}`
            : "";
        return {
          title: `DeFiLlama Stablecoin Supply: ${asset.name ?? matchedSym} (${matchedSym})`,
          observedAtUtc,
          summary: `DeFiLlama reports ${matchedSym} circulating supply at $${(cur / 1e9).toFixed(2)} billion at ${observedAtUtc}${delta !== undefined && deltaPct !== undefined ? ` (24h delta ${formatSignedDelta(delta / 1e6, "M", 1)} / ${formatSignedDelta(deltaPct, "%", 2)})` : ""}${pegStr}.`,
          metrics: [
            {
              label: `${matchedSym} Circulating Supply`,
              value: `$${(cur / 1e9).toFixed(2)} billion`,
              numericValue: cur,
              previousValue: prevDay,
              delta,
              deltaPercent: deltaPct,
              unit: "USD",
              date: isoDate,
              observedAtUtc,
            },
          ],
        };
      }
    }

    let totalCur = 0;
    let totalPrevDay = 0;
    let totalPrevWeek = 0;
    for (const a of assets) {
      totalCur += a.circulating?.peggedUSD ?? 0;
      totalPrevDay += a.circulatingPrevDay?.peggedUSD ?? (a.circulating?.peggedUSD ?? 0);
      totalPrevWeek += a.circulatingPrevWeek?.peggedUSD ?? (a.circulating?.peggedUSD ?? 0);
    }
    const delta1d = totalCur - totalPrevDay;
    const delta1dPct =
      totalPrevDay > 0 ? Math.round((delta1d / totalPrevDay) * 10_000) / 100 : undefined;
    const delta7dPct =
      totalPrevWeek > 0
        ? Math.round(((totalCur - totalPrevWeek) / totalPrevWeek) * 10_000) / 100
        : undefined;

    return {
      title: "DeFiLlama USD Stablecoins Total Circulating Supply",
      observedAtUtc,
      summary: `DeFiLlama reports total USD-pegged stablecoin circulating supply at $${(totalCur / 1e9).toFixed(2)} billion across ${assets.length} assets at ${observedAtUtc} (24h delta ${formatSignedDelta(delta1d / 1e6, "M", 1)} / ${delta1dPct !== undefined ? formatSignedDelta(delta1dPct, "%", 2) : "n/a"}${delta7dPct !== undefined ? `, 7d ${formatSignedDelta(delta7dPct, "%", 2)}` : ""}).`,
      metrics: [
        {
          label: "Total USD Stablecoin Circulating Supply",
          value: `$${(totalCur / 1e9).toFixed(2)} billion`,
          numericValue: totalCur,
          previousValue: totalPrevDay,
          delta: delta1d,
          deltaPercent: delta1dPct,
          unit: "USD",
          date: isoDate,
          observedAtUtc,
        },
      ],
    };
  } catch {
    return null;
  }
}

async function fetchDefiLlamaYieldChart(
  url: string,
  label: string,
  ctx: HarvestContext,
): Promise<{
  observedAtUtc: string;
  summary: string;
  metrics: ExtractedMetric[];
} | null> {
  const res = await ctx.fetchCached(url);
  if (!res) return null;
  try {
    const json = JSON.parse(decodeText(res.bytes)) as {
      data?: Array<{ timestamp?: string; tvlUsd?: number; apy?: number }>;
    };
    const pts = json.data ?? [];
    if (pts.length === 0) return null;
    const latest = pts[pts.length - 1]!;
    const prev = pts.length >= 2 ? pts[pts.length - 2]! : null;
    if (!Number.isFinite(latest.apy ?? NaN)) return null;
    const observedAtUtc = latest.timestamp ?? new Date().toISOString();
    const apy = latest.apy!;
    const prevApy = prev?.apy;
    const deltaApy = prevApy !== undefined ? apy - prevApy : undefined;
    const deltaPct =
      deltaApy !== undefined && prevApy && prevApy !== 0
        ? Math.round((deltaApy / Math.abs(prevApy)) * 10_000) / 100
        : undefined;
    const tvlStr =
      latest.tvlUsd !== undefined ? `, pool TVL $${(latest.tvlUsd / 1e9).toFixed(2)}B` : "";

    return {
      observedAtUtc,
      summary: `DeFiLlama Yields reports ${label} at ${apy.toFixed(3)}% at ${observedAtUtc}${deltaApy !== undefined ? ` (24h delta ${formatSignedDelta(deltaApy * 100, " bps", 1)})` : ""}${tvlStr}.`,
      metrics: [
        {
          label,
          value: `${apy.toFixed(3)}%`,
          numericValue: apy,
          previousValue: prevApy,
          delta: deltaApy !== undefined ? Math.round(deltaApy * 10_000) / 10_000 : undefined,
          deltaPercent: deltaPct,
          unit: "%",
          date: observedAtUtc.slice(0, 10),
          observedAtUtc,
        },
      ],
    };
  } catch {
    return null;
  }
}

/** 5. Binance + CoinGecko + Hyperliquid Public Market Feeds (spot price, 24h delta, funding, OI). */
export class CryptoMarketFeedsAdapter implements PublicSourceAdapter {
  readonly name = "crypto-market-feeds";
  supports(ctx: HarvestContext): boolean {
    if (ctx.domain !== "crypto") return false;
    const q = ctx.market.question.toLowerCase();
    return /\b(bitcoin|btc|ethereum|eth|solana|sol|arbitrum|arb|optimism|op|avax|sui|link|aave|hype|doge|xrp|bnb|price|spot|perp|funding|binance|coingecko|hyperliquid)\b/.test(
      q,
    );
  }

  async discover(ctx: HarvestContext): Promise<RawHarvestedSource[]> {
    const q = ctx.market.question.toLowerCase();
    // Skip pure TVL/stablecoin supply questions unless price/exchange is also referenced
    if (
      /\b(tvl|stablecoin|circulating supply)\b/.test(q) &&
      !/\b(price|spot|perp|funding|binance|coingecko|hyperliquid|trade)\b/.test(q)
    ) {
      return [];
    }

    const assetMap: Array<{
      pattern: RegExp;
      geckoId: string;
      binanceSymbol: string;
      hlCoin: string;
      name: string;
    }> = [
      { pattern: /\bbitcoin\b|\bbtc\b/, geckoId: "bitcoin", binanceSymbol: "BTCUSDT", hlCoin: "BTC", name: "Bitcoin" },
      { pattern: /\bethereum\b|\beth\b/, geckoId: "ethereum", binanceSymbol: "ETHUSDT", hlCoin: "ETH", name: "Ethereum" },
      { pattern: /\bsolana\b|\bsol\b/, geckoId: "solana", binanceSymbol: "SOLUSDT", hlCoin: "SOL", name: "Solana" },
      { pattern: /\barbitrum\b|\barb\b/, geckoId: "arbitrum", binanceSymbol: "ARBUSDT", hlCoin: "ARB", name: "Arbitrum" },
      { pattern: /\bsui\b/, geckoId: "sui", binanceSymbol: "SUIUSDT", hlCoin: "SUI", name: "Sui" },
      { pattern: /\baave\b/, geckoId: "aave", binanceSymbol: "AAVEUSDT", hlCoin: "AAVE", name: "Aave" },
      { pattern: /\bhyperliquid\b|\bhype\b/, geckoId: "hyperliquid", binanceSymbol: "BTCUSDT", hlCoin: "HYPE", name: "Hyperliquid" },
    ];

    const asset = assetMap.find((a) => a.pattern.test(q));
    if (!asset) return [];

    const out: RawHarvestedSource[] = [];
    const [binanceItem, geckoItem, hlItem] = await Promise.all([
      asset.hlCoin !== "HYPE" ? fetchBinanceTicker(asset.binanceSymbol, asset.name, asset.hlCoin, ctx) : Promise.resolve(null),
      fetchCoinGeckoSpot(asset.geckoId, asset.name, asset.hlCoin, ctx),
      fetchHyperliquidPerpCtx(asset.hlCoin, asset.name, ctx),
    ]);

    if (binanceItem) out.push(binanceItem);
    if (hlItem) out.push(hlItem);
    if (geckoItem) out.push(geckoItem);
    return out;
  }
}

async function fetchBinanceTicker(
  symbol: string,
  name: string,
  ticker: string,
  ctx: HarvestContext,
): Promise<RawHarvestedSource | null> {
  const url = `https://api.binance.com/api/v3/ticker/24hr?symbol=${encodeURIComponent(symbol)}`;
  const res = await ctx.fetchCached(url);
  if (!res) return null;
  try {
    const data = JSON.parse(decodeText(res.bytes)) as {
      symbol?: string;
      lastPrice?: string;
      prevClosePrice?: string;
      priceChange?: string;
      priceChangePercent?: string;
      weightedAvgPrice?: string;
      quoteVolume?: string;
      closeTime?: number;
    };
    const lastPrice = Number(data.lastPrice);
    const prevClose = Number(data.prevClosePrice);
    const priceChange = Number(data.priceChange);
    const pctChange = Number(data.priceChangePercent);
    const quoteVol = Number(data.quoteVolume);
    if (!Number.isFinite(lastPrice) || lastPrice <= 0) return null;
    const observedAtUtc =
      typeof data.closeTime === "number" && Number.isFinite(data.closeTime)
        ? new Date(data.closeTime).toISOString()
        : new Date().toISOString();

    return {
      url,
      title: `Binance Spot 24hr Ticker: ${name} (${symbol})`,
      sourceCategory: "exchange_market",
      publishedAt: observedAtUtc,
      rawText: `Binance spot ${symbol} last price $${lastPrice.toLocaleString("en-US", { maximumFractionDigits: 2 })} at ${observedAtUtc} (24h delta ${formatSignedDelta(priceChange, " USD", 2)} / ${formatSignedDelta(pctChange, "%", 2)}, 24h volume $${(quoteVol / 1e9).toFixed(2)}B).`,
      structuredMetrics: [
        {
          label: `${name} (${ticker}) Binance Spot Price`,
          value: `$${lastPrice.toFixed(2)}`,
          numericValue: lastPrice,
          previousValue: Number.isFinite(prevClose) ? prevClose : undefined,
          delta: Number.isFinite(priceChange) ? priceChange : undefined,
          deltaPercent: Number.isFinite(pctChange) ? pctChange : undefined,
          unit: "USD",
          date: observedAtUtc.slice(0, 10),
          observedAtUtc,
        },
      ],
      authorityScore: 0.91,
    };
  } catch {
    return null;
  }
}

async function fetchCoinGeckoSpot(
  geckoId: string,
  name: string,
  ticker: string,
  ctx: HarvestContext,
): Promise<RawHarvestedSource | null> {
  const url = `https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(geckoId)}&vs_currencies=usd&include_24hr_change=true&include_last_updated_at=true`;
  const res = await ctx.fetchCached(url);
  if (!res) return null;
  try {
    const data = JSON.parse(decodeText(res.bytes)) as Record<
      string,
      { usd?: number; usd_24h_change?: number; last_updated_at?: number }
    >;
    const row = data[geckoId];
    if (!row || !Number.isFinite(row.usd ?? NaN)) return null;
    const price = row.usd!;
    const pct = Number.isFinite(row.usd_24h_change ?? NaN) ? row.usd_24h_change! : undefined;
    const prev = pct !== undefined ? price / (1 + pct / 100) : undefined;
    const delta = prev !== undefined ? price - prev : undefined;
    const observedAtUtc =
      typeof row.last_updated_at === "number" && Number.isFinite(row.last_updated_at)
        ? new Date(row.last_updated_at * 1000).toISOString()
        : new Date().toISOString();

    return {
      url,
      title: `CoinGecko Live Spot Price: ${name} (${ticker})`,
      sourceCategory: "exchange_market",
      publishedAt: observedAtUtc,
      rawText: `CoinGecko reports ${name} (${ticker}) spot price at $${price.toLocaleString("en-US", { maximumFractionDigits: 2 })} at ${observedAtUtc}${pct !== undefined ? ` (24h delta ${formatSignedDelta(pct, "%", 2)})` : ""}.`,
      structuredMetrics: [
        {
          label: `${name} (${ticker}) CoinGecko Spot Price`,
          value: `$${price.toFixed(2)}`,
          numericValue: price,
          previousValue: prev !== undefined ? Math.round(prev * 100) / 100 : undefined,
          delta: delta !== undefined ? Math.round(delta * 100) / 100 : undefined,
          deltaPercent: pct !== undefined ? Math.round(pct * 100) / 100 : undefined,
          unit: "USD",
          date: observedAtUtc.slice(0, 10),
          observedAtUtc,
        },
      ],
      authorityScore: 0.89,
    };
  } catch {
    return null;
  }
}

async function fetchHyperliquidPerpCtx(
  coin: string,
  name: string,
  ctx: HarvestContext,
): Promise<RawHarvestedSource | null> {
  const url = "https://api.hyperliquid.xyz/info";
  const body = JSON.stringify({ type: "metaAndAssetCtxs" });
  const headers = { "Content-Type": "application/json" };
  const res = await ctx.fetchCached(url, { method: "POST", body, headers });
  if (!res) return null;

  try {
    const data = JSON.parse(decodeText(res.bytes)) as [
      { universe?: Array<{ name: string }> },
      Array<{
        markPx?: string;
        oraclePx?: string;
        prevDayPx?: string;
        funding?: string;
        openInterest?: string;
        dayNtlVlm?: string;
      }>,
    ];
    const universe = data?.[0]?.universe ?? [];
    const ctxs = data?.[1] ?? [];
    const idx = universe.findIndex((u) => u.name.toUpperCase() === coin.toUpperCase());
    if (idx === -1 || !ctxs[idx]) return null;

    const c = ctxs[idx]!;
    const markPx = Number(c.markPx);
    const prevDayPx = Number(c.prevDayPx);
    const fundingHourly = Number(c.funding);
    const openInterest = Number(c.openInterest);
    const dayNtlVlm = Number(c.dayNtlVlm);
    if (!Number.isFinite(markPx) || markPx <= 0) return null;

    const observedAtUtc = new Date().toISOString();
    const delta = Number.isFinite(prevDayPx) ? markPx - prevDayPx : undefined;
    const deltaPct =
      delta !== undefined && prevDayPx > 0
        ? Math.round((delta / prevDayPx) * 10_000) / 100
        : undefined;
    const fundingAnnPct = Number.isFinite(fundingHourly)
      ? fundingHourly * 24 * 365 * 100
      : undefined;

    return {
      url,
      title: `Hyperliquid Perpetual Market Feed: ${name} (${coin}-PERP)`,
      sourceCategory: "exchange_market",
      publishedAt: observedAtUtc,
      requestMethod: "POST",
      requestBody: body,
      requestHeaders: headers,
      rawText: `Hyperliquid ${coin}-PERP mark price $${markPx.toLocaleString("en-US", { maximumFractionDigits: 2 })} at ${observedAtUtc} (24h delta ${delta !== undefined ? formatSignedDelta(delta, " USD", 2) : "n/a"} / ${deltaPct !== undefined ? formatSignedDelta(deltaPct, "%", 2) : "n/a"}, annualized funding ${fundingAnnPct !== undefined ? formatSignedDelta(fundingAnnPct, "%", 2) : "n/a"}, OI ${Number.isFinite(openInterest) ? openInterest.toFixed(1) : "n/a"} ${coin}, 24h notional volume $${Number.isFinite(dayNtlVlm) ? (dayNtlVlm / 1e9).toFixed(2) : "n/a"}B).`,
      structuredMetrics: [
        {
          label: `${name} (${coin}) Hyperliquid Mark Price`,
          value: `$${markPx.toFixed(2)}`,
          numericValue: markPx,
          previousValue: Number.isFinite(prevDayPx) ? prevDayPx : undefined,
          delta: delta !== undefined ? Math.round(delta * 100) / 100 : undefined,
          deltaPercent: deltaPct,
          unit: "USD",
          date: observedAtUtc.slice(0, 10),
          observedAtUtc,
        },
      ],
      authorityScore: 0.90,
    };
  } catch {
    return null;
  }
}

/** 6. Polymarket Gamma Public API (cross-market implied probability, 24h shift, volume & liquidity). */
const POLYMARKET_GENERIC_WORDS = new Set([
  "will", "before", "after", "above", "below", "exceed", "remain", "stay",
  "trade", "latest", "official", "public", "effective", "total", "usd",
  "us", "united", "states", "feed", "release", "series", "market", "price",
  "rate", "index", "chain", "supply", "january", "february", "march", "april",
  "may", "june", "july", "august", "september", "october", "november", "december",
  "2025", "2026", "2027", "2028", "spot", "penny", "constant", "maturity",
]);

export class PolymarketGammaAdapter implements PublicSourceAdapter {
  readonly name = "polymarket-gamma";
  supports(ctx: HarvestContext): boolean {
    const q = ctx.market.question.toLowerCase();
    return (
      ctx.domain === "crypto" ||
      ctx.domain === "macro" ||
      ctx.domain === "politics" ||
      /\bpolymarket\b|odds|probability|election|bitcoin|ethereum|fed|rate|inflation|treasury/.test(q)
    );
  }

  async discover(ctx: HarvestContext): Promise<RawHarvestedSource[]> {
    const domainKeywords = ctx.keywords.filter(
      (k) =>
        /^[A-Za-z0-9-]+$/.test(k) &&
        k.length >= 3 &&
        !/^\d+$/.test(k) &&
        !POLYMARKET_GENERIC_WORDS.has(k.toLowerCase()),
    );
    const searchTerms = domainKeywords.slice(0, 3);
    if (searchTerms.length === 0) return [];

    const searchUrl = `https://gamma-api.polymarket.com/public-search?q=${encodeURIComponent(searchTerms.join(" "))}`;
    const res = await ctx.fetchCached(searchUrl, { timeoutMs: Math.min(ctx.timeoutMs, 5000) });
    if (!res) return [];

    try {
      const parsed = JSON.parse(decodeText(res.bytes)) as {
        events?: Array<{
          title?: string;
          slug?: string;
          markets?: Array<{
            question?: string;
            slug?: string;
            active?: boolean;
            closed?: boolean;
            outcomes?: string;
            outcomePrices?: string;
            volume24hr?: number;
            liquidityNum?: number;
            oneDayPriceChange?: number;
            updatedAt?: string;
          }>;
        }>;
      };

      const kwLower = new Set(domainKeywords.map((k) => k.toLowerCase()));
      const minOverlap = kwLower.size >= 2 ? 2 : 1;
      const candidates: Array<{
        score: number;
        slug: string;
        question: string;
        yesProb: number;
        oneDayChange: number | null;
        volume24hr: number;
        updatedAt: string;
      }> = [];

      for (const ev of parsed.events ?? []) {
        for (const m of ev.markets ?? []) {
          if (!m.slug || !m.question || m.closed === true) continue;
          const prices = parseJsonStringArray(m.outcomePrices);
          const outcomes = parseJsonStringArray(m.outcomes);
          const yesIdx = outcomes.findIndex((o) => o.toLowerCase() === "yes");
          const priceStr = yesIdx >= 0 ? prices[yesIdx] : prices[0];
          const yesProb = Number(priceStr);
          if (!Number.isFinite(yesProb) || yesProb <= 0 || yesProb >= 1) continue;

          const words = m.question
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, " ")
            .split(/\s+/)
            .filter((w) => w.length >= 3 && !POLYMARKET_GENERIC_WORDS.has(w));
          const uniqueWords = new Set(words);
          let overlap = 0;
          for (const w of uniqueWords) {
            if (kwLower.has(w)) overlap += 1;
          }
          if (overlap < minOverlap) continue;
          const union = kwLower.size + uniqueWords.size - overlap;
          const jaccard = union > 0 ? overlap / union : 0;
          if (jaccard < 0.2) continue;

          const vol = Number(m.volume24hr ?? 0);
          candidates.push({
            score: overlap * 12 + jaccard * 20 + Math.log10(1 + Math.max(0, vol)),
            slug: m.slug,
            question: m.question.trim(),
            yesProb,
            oneDayChange: Number.isFinite(m.oneDayPriceChange ?? NaN)
              ? m.oneDayPriceChange!
              : null,
            volume24hr: vol,
            updatedAt: m.updatedAt ?? new Date().toISOString(),
          });
        }
      }

      candidates.sort((a, b) => b.score - a.score);
      const top = candidates[0];
      if (!top) return [];

      const marketUrl = `https://gamma-api.polymarket.com/markets?slug=${encodeURIComponent(top.slug)}`;
      const yesPct = top.yesProb * 100;
      const deltaPp =
        top.oneDayChange !== null ? Math.round(top.oneDayChange * 10_000) / 100 : undefined;
      const prevProbPct =
        deltaPp !== undefined ? Math.round((yesPct - deltaPp) * 100) / 100 : undefined;
      const deltaStr =
        deltaPp !== undefined ? ` (24h delta ${formatSignedDelta(deltaPp, "pp", 2)})` : "";

      return [
        {
          url: marketUrl,
          title: `Polymarket Gamma Live Odds: ${top.question}`,
          sourceCategory: "prediction_market",
          publishedAt: top.updatedAt,
          rawText: `Polymarket Gamma market "${top.question}" implies ${yesPct.toFixed(1)}% YES probability at ${top.updatedAt}${deltaStr} with 24h trading volume $${Math.round(top.volume24hr).toLocaleString("en-US")}.`,
          structuredMetrics: [
            {
              label: `Polymarket Implied Probability (${top.slug})`,
              value: `${yesPct.toFixed(1)}%`,
              numericValue: yesPct,
              previousValue: prevProbPct,
              delta: deltaPp,
              unit: "%",
              date: top.updatedAt.slice(0, 10),
              observedAtUtc: top.updatedAt,
            },
          ],
          authorityScore: 0.84,
        },
      ];
    } catch {
      return [];
    }
  }
}

function parseJsonStringArray(raw?: string): string[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw) as unknown;
    return Array.isArray(arr) ? arr.map(String) : [];
  } catch {
    return [];
  }
}

/** 7. SEC EDGAR Public Full-Text Search (Filings: 8-K, 10-K, S-1, etc.). */
export class SecEdgarAdapter implements PublicSourceAdapter {
  readonly name = "sec-edgar";
  supports(ctx: HarvestContext): boolean {
    const q = ctx.market.question.toLowerCase();
    return (
      ctx.domain === "corporate_filing" ||
      /\b(sec|filing|10-k|8-k|s-1|etf|ipo|earnings)\b/.test(q)
    );
  }

  async discover(ctx: HarvestContext): Promise<RawHarvestedSource[]> {
    const qTerms = ctx.keywords.slice(0, 4).join(" ");
    if (!qTerms) return [];
    const searchUrl = `https://efts.sec.gov/LATEST/search-index?q=${encodeURIComponent(`"${qTerms}"`)}&forms=8-K,10-K,10-Q,S-1`;
    const res = await ctx.fetchCached(searchUrl, { timeoutMs: Math.min(ctx.timeoutMs, 6000) });
    if (!res) return [];
    try {
      const data = JSON.parse(decodeText(res.bytes)) as {
        hits?: {
          hits?: Array<{
            _source?: {
              display_names?: string[];
              form?: string;
              file_date?: string;
              adsh?: string;
              ciks?: string[];
            };
          }>;
        };
      };
      const hits = data.hits?.hits ?? [];
      const out: RawHarvestedSource[] = [];
      for (const hit of hits.slice(0, 2)) {
        const src = hit._source;
        const cik = src?.ciks?.[0]?.replace(/^0+/, "");
        const adsh = src?.adsh;
        if (!cik || !adsh) continue;
        const adshNoDash = adsh.replace(/-/g, "");
        const filingUrl = `https://www.sec.gov/Archives/edgar/data/${cik}/${adshNoDash}/${adsh}-index.htm`;
        out.push({
          url: filingUrl,
          title: `SEC ${src?.form ?? "Filing"} - ${src?.display_names?.[0] ?? cik}`,
          sourceCategory: "official_filing",
          publishedAt: src?.file_date ? `${src.file_date}T00:00:00Z` : null,
          authorityScore: 0.98,
        });
      }
      return out;
    } catch {
      return [];
    }
  }
}

/** 8. arXiv Official Atom API (Academic & AI/ML primary preprints + PDFs). */
export class ArxivAcademicAdapter implements PublicSourceAdapter {
  readonly name = "arxiv-academic";
  supports(ctx: HarvestContext): boolean {
    return ctx.domain === "tech_ai";
  }

  async discover(ctx: HarvestContext): Promise<RawHarvestedSource[]> {
    const terms = ctx.keywords.slice(0, 4);
    if (terms.length === 0) return [];
    const query = terms.map((t) => `all:${t}`).join("+AND+");
    const apiUrl = `https://export.arxiv.org/api/query?search_query=${query}&sortBy=submittedDate&sortOrder=descending&max_results=3`;
    const res = await ctx.fetchCached(apiUrl, { timeoutMs: Math.min(ctx.timeoutMs, 6000) });
    if (!res) return [];
    try {
      const xml = decodeText(res.bytes);
      const entries = xml.match(/<entry>[\s\S]*?<\/entry>/gi) ?? [];
      const out: RawHarvestedSource[] = [];
      for (const entry of entries.slice(0, 2)) {
        const id = extractXmlTag(entry, "id");
        const title = extractXmlTag(entry, "title")?.replace(/\s+/g, " ").trim();
        const published = extractXmlTag(entry, "published") ?? null;
        const summary = extractXmlTag(entry, "summary")?.replace(/\s+/g, " ").trim();
        if (!id || !title) continue;
        const httpsUrl = id.replace(/^http:\/\//i, "https://");
        out.push({
          url: httpsUrl,
          title: `arXiv: ${title}`,
          sourceCategory: "academic_paper",
          publishedAt: published,
          rawText: summary ?? undefined,
          authorityScore: 0.92,
        });
      }
      return out;
    } catch {
      return [];
    }
  }
}

/** 9. GitHub Public Releases API (for software/AI/protocol launch milestones). */
export class GithubReleasesAdapter implements PublicSourceAdapter {
  readonly name = "github-releases";
  supports(ctx: HarvestContext): boolean {
    const q = ctx.market.question.toLowerCase();
    return /\b(github|sdk|release|open[- ]source|repo|repository|commit|version|library|framework)\b/.test(
      q,
    );
  }

  async discover(ctx: HarvestContext): Promise<RawHarvestedSource[]> {
    const terms = ctx.keywords.slice(0, 3).join(" ");
    if (!terms) return [];
    const searchUrl = `https://api.github.com/search/repositories?q=${encodeURIComponent(terms)}&sort=stars&order=desc&per_page=2`;
    const res = await ctx.fetchCached(searchUrl, { timeoutMs: Math.min(ctx.timeoutMs, 6000) });
    if (!res) return [];
    try {
      const data = JSON.parse(decodeText(res.bytes)) as {
        items?: Array<{
          full_name: string;
          html_url: string;
          description?: string;
          pushed_at?: string;
        }>;
      };
      const out: RawHarvestedSource[] = [];
      for (const repo of (data.items ?? []).slice(0, 2)) {
        const relUrl = `https://api.github.com/repos/${repo.full_name}/releases/latest`;
        const relRes = await ctx.fetchCached(relUrl, { timeoutMs: 4000 });
        if (relRes) {
          try {
            const rel = JSON.parse(decodeText(relRes.bytes)) as {
              html_url?: string;
              tag_name?: string;
              published_at?: string;
              body?: string;
            };
            if (rel.html_url) {
              out.push({
                url: rel.html_url,
                title: `GitHub Release ${repo.full_name} ${rel.tag_name ?? ""}`.trim(),
                sourceCategory: "code_release",
                publishedAt: rel.published_at ?? null,
                rawText: rel.body?.slice(0, 2000),
                authorityScore: 0.90,
              });
              continue;
            }
          } catch {
            // fallback to repo page
          }
        }
        out.push({
          url: repo.html_url,
          title: `GitHub Repository ${repo.full_name}`,
          sourceCategory: "code_release",
          publishedAt: repo.pushed_at ?? null,
          rawText: repo.description,
          authorityScore: 0.84,
        });
      }
      return out;
    } catch {
      return [];
    }
  }
}

/** 10. GDELT 2.0 Global Public Primary News Index (general/politics/news fallback). */
export class GdeltPrimaryNewsAdapter implements PublicSourceAdapter {
  readonly name = "gdelt-news";
  supports(ctx: HarvestContext): boolean {
    // Run for general/politics markets or markets with no declared primary dataSources
    return (
      ctx.domain === "politics" ||
      ctx.domain === "general" ||
      ctx.market.dataSources.length === 0
    );
  }

  async discover(ctx: HarvestContext): Promise<RawHarvestedSource[]> {
    const terms = ctx.keywords
      .filter((k) => /^[A-Za-z0-9-]+$/.test(k) && k.length >= 3)
      .slice(0, 4);
    if (terms.length === 0) return [];
    const query = terms.join(" ");
    const apiUrl = `https://api.gdeltproject.org/api/v2/doc/doc?query=${encodeURIComponent(query)}&mode=ArtList&maxrecords=6&format=json&sort=DateDesc`;
    const res = await ctx.fetchCached(apiUrl, { timeoutMs: Math.min(ctx.timeoutMs, 3500) });
    if (!res) return [];
    try {
      const data = JSON.parse(decodeText(res.bytes)) as {
        articles?: Array<{
          url?: string;
          title?: string;
          seendate?: string;
          language?: string;
        }>;
      };
      const out: RawHarvestedSource[] = [];
      for (const art of data.articles ?? []) {
        if (!art.url || !art.title) continue;
        if (art.language && art.language.toLowerCase() !== "english") continue;
        const isoDate = parseGdeltDate(art.seendate);
        out.push({
          url: art.url,
          title: art.title.trim(),
          sourceCategory: "primary_news",
          publishedAt: isoDate,
          authorityScore: 0.78,
        });
        if (out.length >= 3) break;
      }
      return out;
    } catch {
      return [];
    }
  }
}

async function fetchRssMatches(
  feedUrl: string,
  ctx: HarvestContext,
  category: RawHarvestedSource["sourceCategory"],
  maxItems: number,
): Promise<RawHarvestedSource[]> {
  const res = await ctx.fetchCached(feedUrl);
  if (!res) return [];
  try {
    const xml = decodeText(res.bytes);
    const items = xml.match(/<item>[\s\S]*?<\/item>/gi) ?? [];
    const out: RawHarvestedSource[] = [];
    for (const item of items.slice(0, 15)) {
      const link = extractXmlTag(item, "link");
      const title = extractXmlTag(item, "title");
      const pubDate = extractXmlTag(item, "pubDate");
      if (!link || !title) continue;
      const isoUtc =
        pubDate && Number.isFinite(Date.parse(pubDate))
          ? new Date(pubDate).toISOString()
          : null;
      out.push({
        url: link.trim(),
        title: title.trim(),
        sourceCategory: category,
        publishedAt: isoUtc,
        authorityScore: 0.96,
      });
      if (out.length >= maxItems) break;
    }
    return out;
  } catch {
    return [];
  }
}

function extractXmlTag(xml: string, tag: string): string | null {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = xml.match(new RegExp(`<${escaped}[^>]*>([\\s\\S]*?)</${escaped}>`, "i"));
  if (!m) return null;
  return (m[1] ?? "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").trim();
}

function parseGdeltDate(seendate?: string): string | null {
  if (!seendate) return null;
  const m = seendate.match(/^(\d{4})(\d{2})(\d{2})T?(\d{2})?(\d{2})?(\d{2})?/);
  if (!m) return null;
  if (m[4] && m[5] && m[6]) {
    return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`;
  }
  return `${m[1]}-${m[2]}-${m[3]}T00:00:00Z`;
}

export class MultiSourceHarvester {
  private readonly adapters: PublicSourceAdapter[];
  private readonly userAgent: string;
  private readonly timeoutMs: number;
  private readonly maxSourcesPerMarket: number;
  private readonly httpClient: ResilientHttpClient;

  constructor(opts: {
    userAgent: string;
    timeoutMs: number;
    maxSourcesPerMarket: number;
    adapters?: PublicSourceAdapter[];
    fetchFn?: typeof fetch;
    httpClient?: ResilientHttpClient;
  }) {
    this.userAgent = opts.userAgent;
    this.timeoutMs = opts.timeoutMs;
    this.maxSourcesPerMarket = opts.maxSourcesPerMarket;
    this.httpClient =
      opts.httpClient ??
      new ResilientHttpClient({
        fetchFn: opts.fetchFn,
        maxRetries: 2,
        baseDelayMs: 250,
        maxDelayMs: 4_000,
      });
    this.adapters = opts.adapters ?? [
      new MarketDataSourcesAdapter(),
      new FredMacroAdapter(),
      new UsTreasuryAdapter(),
      new DefiLlamaCryptoAdapter(),
      new CryptoMarketFeedsAdapter(),
      new PolymarketGammaAdapter(),
      new SecEdgarAdapter(),
      new ArxivAcademicAdapter(),
      new GithubReleasesAdapter(),
      new GdeltPrimaryNewsAdapter(),
    ];
  }

  getHttpClient(): ResilientHttpClient {
    return this.httpClient;
  }

  async harvestAndVerify(
    market: CompetitionMarket,
    opts: { seenHashes?: SeenEvidenceHashRecord[] } = {},
  ): Promise<{ rawCount: number; verified: VerifiedSource[] }> {
    const keywords = extractQuestionKeywords(market);
    const domain = classifyMarketDomain(market);
    const responseCache = new Map<string, Promise<PrefetchedResponse | null>>();

    const fetchCached: HarvestContext["fetchCached"] = async (url, fetchOpts = {}) => {
      const method = fetchOpts.method ?? "GET";
      const key = cacheKey(method, url, fetchOpts.body);
      const existing = responseCache.get(key);
      if (existing) return existing;

      const promise = (async (): Promise<PrefetchedResponse | null> => {
        try {
          const res = await this.httpClient.fetch(url, {
            method,
            redirect: "follow",
            body: fetchOpts.body,
            timeoutMs: fetchOpts.timeoutMs ?? this.timeoutMs,
            headers: {
              "User-Agent": this.userAgent,
              Accept: "application/json,application/xml,text/csv,text/plain,*/*;q=0.8",
              ...(fetchOpts.headers ?? {}),
            },
          });
          if (!res.ok) return null;
          const bytes = new Uint8Array(await res.arrayBuffer());
          return {
            status: res.status,
            url: res.url || url,
            contentType: res.headers.get("content-type") ?? "text/plain",
            lastModified: res.headers.get("last-modified"),
            bytes,
          };
        } catch {
          return null;
        }
      })();

      responseCache.set(key, promise);
      return promise;
    };

    const ctx: HarvestContext = {
      market,
      keywords,
      domain,
      userAgent: this.userAgent,
      timeoutMs: this.timeoutMs,
      fetchCached,
    };

    const matchingAdapters = this.adapters.filter((a) => a.supports(ctx));
    const discoveredLists = await Promise.all(
      matchingAdapters.map(async (adapter) => {
        try {
          return await adapter.discover(ctx);
        } catch {
          return [];
        }
      }),
    );

    // Deduplicate candidate URLs canonically before verification,
    // merging richer structuredMetrics/publishedAt/rawText from specialized adapters.
    const byCanonical = new Map<string, RawHarvestedSource>();
    for (const list of discoveredLists) {
      for (const candidate of list) {
        try {
          const canon = cacheKey(
            candidate.requestMethod ?? "GET",
            candidate.url,
            candidate.requestBody,
          );
          const prev = byCanonical.get(canon);
          if (!prev) {
            byCanonical.set(canon, { ...candidate });
          } else {
            byCanonical.set(canon, {
              ...prev,
              title:
                prev.sourceCategory === "market_data_source" &&
                candidate.sourceCategory !== "market_data_source"
                  ? candidate.title
                  : prev.title,
              publishedAt: prev.publishedAt ?? candidate.publishedAt,
              rawText: prev.rawText ?? candidate.rawText,
              snippet: prev.snippet ?? candidate.snippet,
              requestMethod: prev.requestMethod ?? candidate.requestMethod,
              requestBody: prev.requestBody ?? candidate.requestBody,
              requestHeaders: prev.requestHeaders ?? candidate.requestHeaders,
              structuredMetrics: [
                ...(prev.structuredMetrics ?? []),
                ...(candidate.structuredMetrics ?? []),
              ],
              authorityScore: Math.max(
                prev.authorityScore ?? 0.7,
                candidate.authorityScore ?? 0.7,
              ),
            });
          }
        } catch {
          continue;
        }
      }
    }
    const rawCandidates = Array.from(byCanonical.values());
    const cappedCandidates = rawCandidates.slice(0, this.maxSourcesPerMarket);

    const verifiedResults = await Promise.all(
      cappedCandidates.map(async (raw) => {
        const key = cacheKey(raw.requestMethod ?? "GET", raw.url, raw.requestBody);
        const prefetchedPromise = responseCache.get(key);
        const prefetched = prefetchedPromise ? (await prefetchedPromise) ?? undefined : undefined;
        return verifyAndFetchSource({
          raw,
          questionKeywords: keywords,
          userAgent: this.userAgent,
          timeoutMs: this.timeoutMs,
          httpClient: this.httpClient,
          prefetched,
        });
      }),
    );

    const filtered = verifiedResults.filter((v): v is VerifiedSource => {
      if (v === null) return false;
      if (
        v.sourceCategory === "market_data_source" ||
        v.sourceCategory === "central_bank_macro" ||
        v.sourceCategory === "treasury_fiscal" ||
        v.sourceCategory === "onchain_protocol" ||
        v.sourceCategory === "exchange_market" ||
        v.sourceCategory === "prediction_market" ||
        v.sourceCategory === "official_filing"
      ) {
        return true;
      }
      return v.relevanceScore >= 0.3;
    });

    const ranked = rankVerifiedSourcesByQuality(
      filtered,
      market.address,
      opts.seenHashes ?? [],
    );

    return { rawCount: rawCandidates.length, verified: ranked };
  }
}
