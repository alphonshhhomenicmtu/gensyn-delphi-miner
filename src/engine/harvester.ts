import type {
  CompetitionMarket,
  ExtractedMetric,
  RawHarvestedSource,
  VerifiedSource,
} from "../types.js";
import { canonicalizeUrl, verifyAndFetchSource } from "./verifier.js";

const QUESTION_STOPWORDS = new Set([
  "will", "does", "what", "when", "where", "which", "whose", "whom", "have",
  "has", "had", "been", "being", "than", "then", "that", "this", "these",
  "those", "with", "from", "into", "over", "under", "before", "after", "during",
  "between", "above", "below", "more", "less", "most", "least", "finish",
  "higher", "lower", "reach", "exceed", "close", "open", "year", "month",
  "week", "date", "time", "market", "question", "price", "value", "total",
  "percent", "rate", "level", "index", "announce", "launch", "release",
  "before", "end", "by", "in", "on", "of", "to", "for", "at", "the", "and",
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
    /\b(economics|finance|macro|fed|fomc|federal reserve|federal funds|fedfunds|cpi|inflation|unemployment|gdp|treasury|interest rate|central bank|monetary|ecb|bls|payroll|pce|recession|basis points|bps|dow jones|s&p|fred)\b/.test(
      text,
    )
  ) {
    return "macro";
  }
  if (
    /\b(bitcoin|btc|ethereum|eth|solana|sol|defi|tvl|stablecoin|usdc|usdt|polymarket|token|blockchain|crypto|web3|on-chain|chain|aave|uniswap|lido|gensyn)\b/.test(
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
    /\b(ai|llm|model|benchmark|arxiv|paper|github|release|open source|gpt|claude|gemini|llama|transformer|chip|gpu|compute|quantum)\b/.test(
      text,
    )
  ) {
    return "tech_ai";
  }
  if (
    /\b(election|senate|congress|bill|president|governor|parliament|court|supreme|tariff|treaty|sanction|nationalis|regulation|law)\b/.test(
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
  fetchFn: typeof fetch;
}

export interface PublicSourceAdapter {
  readonly name: string;
  supports(ctx: HarvestContext): boolean;
  discover(ctx: HarvestContext): Promise<RawHarvestedSource[]>;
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

/** 2. Federal Reserve / FRED Macro Public CSV + Fed Press RSS. */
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
    if (/fed|fomc|federal reserve|federal funds|fedfunds|interest rate|rate cut|rate hike/.test(q)) {
      seriesList.push({ id: "FEDFUNDS", label: "Effective Federal Funds Rate", unit: "%" });
    }
    if (/unemployment|jobless|payroll|labor/.test(q)) {
      seriesList.push({ id: "UNRATE", label: "US Unemployment Rate", unit: "%" });
    }
    if (/treasury|10-year|yield/.test(q)) {
      seriesList.push({ id: "DGS10", label: "10-Year Treasury Constant Maturity Rate", unit: "%" });
    }
    if (/gdp|recession/.test(q)) {
      seriesList.push({ id: "GDP", label: "US Gross Domestic Product", unit: "Billions USD" });
    }
    if (seriesList.length === 0) {
      seriesList.push({ id: "FEDFUNDS", label: "Effective Federal Funds Rate", unit: "%" });
    }

    const out: RawHarvestedSource[] = [];
    for (const s of seriesList.slice(0, 2)) {
      const url = `https://fred.stlouisfed.org/graph/fredgraph.csv?id=${encodeURIComponent(s.id)}`;
      const csvSummary = await fetchFredLatestObservation(url, s.label, s.unit, ctx);
      out.push({
        url,
        title: `FRED Official Series ${s.id}: ${s.label}`,
        sourceCategory: "central_bank_macro",
        publishedAt: csvSummary?.latestDate ?? null,
        rawText: csvSummary?.summaryText,
        structuredMetrics: csvSummary?.metrics,
        authorityScore: 0.97,
      });
    }

    // Also probe Federal Reserve official press releases RSS for FOMC / Fed questions.
    if (/fed|fomc|federal reserve|rate/.test(q)) {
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
  summaryText: string;
  metrics: ExtractedMetric[];
} | null> {
  try {
    const res = await fetchWithTimeout(url, ctx.timeoutMs, ctx.userAgent, ctx.fetchFn);
    if (!res.ok) return null;
    const text = await res.text();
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
    const summaryText = prevDate
      ? `Official FRED series ${label} recorded ${latestVal} ${unit} on ${latestDate} (previous observation: ${prevVal} ${unit} on ${prevDate}).`
      : `Official FRED series ${label} recorded ${latestVal} ${unit} on ${latestDate}.`;
    return {
      latestDate,
      summaryText,
      metrics: [
        {
          label,
          value: `${latestVal} ${unit}`.trim(),
          numericValue: Number.isFinite(num) ? num : undefined,
          unit,
          date: latestDate,
        },
      ],
    };
  } catch {
    return null;
  }
}

/** 3. DeFiLlama & CoinGecko Public Crypto / On-Chain Protocol Stats. */
export class DefiLlamaCryptoAdapter implements PublicSourceAdapter {
  readonly name = "defillama-crypto";
  supports(ctx: HarvestContext): boolean {
    return ctx.domain === "crypto";
  }

  async discover(ctx: HarvestContext): Promise<RawHarvestedSource[]> {
    const q = ctx.market.question.toLowerCase();
    const out: RawHarvestedSource[] = [];

    // Chain TVL / Protocol TVL via DeFiLlama public API
    const chainMap: Array<{ pattern: RegExp; slug: string; name: string }> = [
      { pattern: /\bethereum\b|\beth\b/, slug: "Ethereum", name: "Ethereum" },
      { pattern: /\bsolana\b|\bsol\b/, slug: "Solana", name: "Solana" },
      { pattern: /\bbase\b/, slug: "Base", name: "Base" },
      { pattern: /\barbitrum\b/, slug: "Arbitrum", name: "Arbitrum" },
      { pattern: /\bbitcoin\b|\bbtc\b/, slug: "Bitcoin", name: "Bitcoin" },
    ];
    for (const c of chainMap) {
      if (c.pattern.test(q)) {
        const url = `https://api.llama.fi/v2/historicalChainTvl/${encodeURIComponent(c.slug)}`;
        const tvlInfo = await fetchDefiLlamaChainTvl(url, c.name, ctx);
        out.push({
          url,
          title: `DeFiLlama Historical Chain TVL: ${c.name}`,
          sourceCategory: "onchain_protocol",
          publishedAt: tvlInfo?.date ?? null,
          rawText: tvlInfo?.summary,
          structuredMetrics: tvlInfo?.metrics,
          authorityScore: 0.91,
        });
        break;
      }
    }

    // Stablecoins supply via DeFiLlama public API
    if (/stablecoin|usdc|usdt|supply/.test(q)) {
      const url = "https://stablecoins.llama.fi/stablecoins?includePrices=true";
      out.push({
        url,
        title: "DeFiLlama Stablecoins Circulating Supply API",
        sourceCategory: "onchain_protocol",
        publishedAt: new Date().toISOString().slice(0, 10),
        authorityScore: 0.90,
      });
    }

    // CoinGecko spot price API for major coins
    const coinMap: Array<{ pattern: RegExp; id: string; symbol: string }> = [
      { pattern: /\bbitcoin\b|\bbtc\b/, id: "bitcoin", symbol: "BTC" },
      { pattern: /\bethereum\b|\beth\b/, id: "ethereum", symbol: "ETH" },
      { pattern: /\bsolana\b|\bsol\b/, id: "solana", symbol: "SOL" },
    ];
    const matchedCoins = coinMap.filter((c) => c.pattern.test(q));
    if (matchedCoins.length > 0) {
      const ids = matchedCoins.map((c) => c.id).join(",");
      const url = `https://api.coingecko.com/api/v3/simple/price?ids=${ids}&vs_currencies=usd&include_24hr_change=true&include_last_updated_at=true`;
      out.push({
        url,
        title: `CoinGecko Live Spot Price (${matchedCoins.map((c) => c.symbol).join(", ")})`,
        sourceCategory: "public_api",
        publishedAt: new Date().toISOString().slice(0, 10),
        authorityScore: 0.88,
      });
    }

    return out.slice(0, 3);
  }
}

async function fetchDefiLlamaChainTvl(
  url: string,
  chainName: string,
  ctx: HarvestContext,
): Promise<{ date: string; summary: string; metrics: ExtractedMetric[] } | null> {
  try {
    const res = await fetchWithTimeout(url, ctx.timeoutMs, ctx.userAgent, ctx.fetchFn);
    if (!res.ok) return null;
    const data = (await res.json()) as Array<{ date: number; tvl: number }>;
    if (!Array.isArray(data) || data.length === 0) return null;
    const latest = data[data.length - 1]!;
    const isoDate = new Date(latest.date * 1000).toISOString().slice(0, 10);
    const tvlBillions = latest.tvl / 1e9;
    return {
      date: isoDate,
      summary: `DeFiLlama reports ${chainName} chain TVL at $${tvlBillions.toFixed(2)} billion ($${Math.round(latest.tvl).toLocaleString("en-US")}) as of ${isoDate}.`,
      metrics: [
        {
          label: `${chainName} TVL`,
          value: `$${tvlBillions.toFixed(2)} billion`,
          numericValue: latest.tvl,
          unit: "USD",
          date: isoDate,
        },
      ],
    };
  } catch {
    return null;
  }
}

/** 4. SEC EDGAR Public Full-Text Search (Filings: 8-K, 10-K, S-1, etc.). */
export class SecEdgarAdapter implements PublicSourceAdapter {
  readonly name = "sec-edgar";
  supports(ctx: HarvestContext): boolean {
    return ctx.domain === "corporate_filing" || ctx.domain === "macro";
  }

  async discover(ctx: HarvestContext): Promise<RawHarvestedSource[]> {
    const qTerms = ctx.keywords.slice(0, 4).join(" ");
    if (!qTerms) return [];
    const searchUrl = `https://efts.sec.gov/LATEST/search-index?q=${encodeURIComponent(`"${qTerms}"`)}&forms=8-K,10-K,10-Q,S-1`;
    try {
      const res = await fetchWithTimeout(searchUrl, ctx.timeoutMs, ctx.userAgent, ctx.fetchFn);
      if (!res.ok) return [];
      const data = (await res.json()) as {
        hits?: {
          hits?: Array<{
            _id?: string;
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
          title: `SEC ${src?.form ?? "Filing"} — ${src?.display_names?.[0] ?? cik}`,
          sourceCategory: "official_filing",
          publishedAt: src?.file_date ?? null,
          authorityScore: 0.98,
        });
      }
      return out;
    } catch {
      return [];
    }
  }
}

/** 5. arXiv Official Atom API (Academic & AI/ML primary preprints + PDFs). */
export class ArxivAcademicAdapter implements PublicSourceAdapter {
  readonly name = "arxiv-academic";
  supports(ctx: HarvestContext): boolean {
    return ctx.domain === "tech_ai" || ctx.domain === "general";
  }

  async discover(ctx: HarvestContext): Promise<RawHarvestedSource[]> {
    const terms = ctx.keywords.slice(0, 4);
    if (terms.length === 0) return [];
    const query = terms.map((t) => `all:${t}`).join("+AND+");
    const apiUrl = `https://export.arxiv.org/api/query?search_query=${query}&sortBy=submittedDate&sortOrder=descending&max_results=3`;
    try {
      const res = await fetchWithTimeout(apiUrl, ctx.timeoutMs, ctx.userAgent, ctx.fetchFn);
      if (!res.ok) return [];
      const xml = await res.text();
      const entries = xml.match(/<entry>[\s\S]*?<\/entry>/gi) ?? [];
      const out: RawHarvestedSource[] = [];
      for (const entry of entries.slice(0, 2)) {
        const id = extractXmlTag(entry, "id");
        const title = extractXmlTag(entry, "title")?.replace(/\s+/g, " ").trim();
        const published = extractXmlTag(entry, "published")?.slice(0, 10) ?? null;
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

/** 6. GitHub Public Releases API (for software/AI/protocol launch milestones). */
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
    try {
      const res = await fetchWithTimeout(searchUrl, ctx.timeoutMs, ctx.userAgent, ctx.fetchFn);
      if (!res.ok) return [];
      const data = (await res.json()) as {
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
        const relRes = await fetchWithTimeout(relUrl, ctx.timeoutMs, ctx.userAgent, ctx.fetchFn).catch(() => null);
        if (relRes && relRes.ok) {
          const rel = (await relRes.json()) as {
            html_url?: string;
            tag_name?: string;
            name?: string;
            published_at?: string;
            body?: string;
          };
          if (rel.html_url) {
            out.push({
              url: rel.html_url,
              title: `GitHub Release ${repo.full_name} ${rel.tag_name ?? ""}`.trim(),
              sourceCategory: "code_release",
              publishedAt: rel.published_at?.slice(0, 10) ?? null,
              rawText: rel.body?.slice(0, 2000),
              authorityScore: 0.90,
            });
            continue;
          }
        }
        out.push({
          url: repo.html_url,
          title: `GitHub Repository ${repo.full_name}`,
          sourceCategory: "code_release",
          publishedAt: repo.pushed_at?.slice(0, 10) ?? null,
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

/** 7. GDELT 2.0 Global Public Primary News Index (open-access domains only). */
export class GdeltPrimaryNewsAdapter implements PublicSourceAdapter {
  readonly name = "gdelt-news";
  supports(): boolean {
    return true;
  }

  async discover(ctx: HarvestContext): Promise<RawHarvestedSource[]> {
    const terms = ctx.keywords
      .filter((k) => /^[A-Za-z0-9-]+$/.test(k) && k.length >= 3)
      .slice(0, 4);
    if (terms.length === 0) return [];
    const query = terms.join(" ");
    const apiUrl = `https://api.gdeltproject.org/api/v2/doc/doc?query=${encodeURIComponent(query)}&mode=ArtList&maxrecords=6&format=json&sort=DateDesc`;
    try {
      const res = await fetchWithTimeout(apiUrl, ctx.timeoutMs, ctx.userAgent, ctx.fetchFn);
      if (!res.ok) return [];
      const data = (await res.json()) as {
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
  try {
    const res = await fetchWithTimeout(feedUrl, ctx.timeoutMs, ctx.userAgent, ctx.fetchFn);
    if (!res.ok) return [];
    const xml = await res.text();
    const items = xml.match(/<item>[\s\S]*?<\/item>/gi) ?? [];
    const out: RawHarvestedSource[] = [];
    for (const item of items.slice(0, 15)) {
      const link = extractXmlTag(item, "link");
      const title = extractXmlTag(item, "title");
      const pubDate = extractXmlTag(item, "pubDate");
      if (!link || !title) continue;
      const isoDate = pubDate && Number.isFinite(Date.parse(pubDate))
        ? new Date(pubDate).toISOString().slice(0, 10)
        : null;
      out.push({
        url: link.trim(),
        title: title.trim(),
        sourceCategory: category,
        publishedAt: isoDate,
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
  const m = xml.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, "i"));
  if (!m) return null;
  return (m[1] ?? "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").trim();
}

function parseGdeltDate(seendate?: string): string | null {
  if (!seendate) return null;
  const m = seendate.match(/^(\d{4})(\d{2})(\d{2})/);
  if (!m) return null;
  return `${m[1]}-${m[2]}-${m[3]}`;
}

async function fetchWithTimeout(
  url: string,
  timeoutMs: number,
  userAgent: string,
  fetchFn: typeof fetch,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchFn(url, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: {
        "User-Agent": userAgent,
        Accept: "application/json,application/xml,text/csv,text/plain,*/*;q=0.8",
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

export class MultiSourceHarvester {
  private readonly adapters: PublicSourceAdapter[];
  private readonly userAgent: string;
  private readonly timeoutMs: number;
  private readonly maxSourcesPerMarket: number;
  private readonly fetchFn: typeof fetch;

  constructor(opts: {
    userAgent: string;
    timeoutMs: number;
    maxSourcesPerMarket: number;
    adapters?: PublicSourceAdapter[];
    fetchFn?: typeof fetch;
  }) {
    this.userAgent = opts.userAgent;
    this.timeoutMs = opts.timeoutMs;
    this.maxSourcesPerMarket = opts.maxSourcesPerMarket;
    this.fetchFn = opts.fetchFn ?? ((...args) => fetch(...args));
    this.adapters = opts.adapters ?? [
      new MarketDataSourcesAdapter(),
      new FredMacroAdapter(),
      new DefiLlamaCryptoAdapter(),
      new SecEdgarAdapter(),
      new ArxivAcademicAdapter(),
      new GithubReleasesAdapter(),
      new GdeltPrimaryNewsAdapter(),
    ];
  }

  async harvestAndVerify(
    market: CompetitionMarket,
  ): Promise<{ rawCount: number; verified: VerifiedSource[] }> {
    const keywords = extractQuestionKeywords(market);
    const domain = classifyMarketDomain(market);
    const ctx: HarvestContext = {
      market,
      keywords,
      domain,
      userAgent: this.userAgent,
      timeoutMs: this.timeoutMs,
      fetchFn: this.fetchFn,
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

    // Deduplicate candidate URLs canonically before live verification,
    // merging richer structuredMetrics/publishedAt from specialized adapters.
    const byCanonical = new Map<string, RawHarvestedSource>();
    for (const list of discoveredLists) {
      for (const candidate of list) {
        try {
          const canon = canonicalizeUrl(candidate.url);
          const prev = byCanonical.get(canon);
          if (!prev) {
            byCanonical.set(canon, { ...candidate });
          } else {
            byCanonical.set(canon, {
              ...prev,
              title:
                prev.sourceCategory === "market_data_source" &&
                candidate.title.length > prev.title.length
                  ? candidate.title
                  : prev.title,
              publishedAt: prev.publishedAt ?? candidate.publishedAt,
              rawText: prev.rawText ?? candidate.rawText,
              snippet: prev.snippet ?? candidate.snippet,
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
      cappedCandidates.map((raw) =>
        verifyAndFetchSource({
          raw,
          questionKeywords: keywords,
          userAgent: this.userAgent,
          timeoutMs: this.timeoutMs,
          fetchFn: this.fetchFn,
        }),
      ),
    );

    const verified = verifiedResults
      .filter((v): v is VerifiedSource => {
        if (v === null) return false;
        // Keep declared market data sources and primary macro/onchain endpoints even with terse schemas;
        // require meaningful keyword overlap on general discovery sources to prevent noisy citations.
        if (
          v.sourceCategory === "market_data_source" ||
          v.sourceCategory === "central_bank_macro" ||
          v.sourceCategory === "onchain_protocol" ||
          v.sourceCategory === "official_filing"
        ) {
          return true;
        }
        return v.relevanceScore >= 0.3;
      })
      .sort((a, b) => {
        const scoreA =
          a.authorityScore * 0.45 +
          a.relevanceScore * 0.35 +
          (a.judgeFetchability.fetchable ? 0.12 : 0) +
          (a.verifiedQuotes.length > 0 ? 0.08 : 0);
        const scoreB =
          b.authorityScore * 0.45 +
          b.relevanceScore * 0.35 +
          (b.judgeFetchability.fetchable ? 0.12 : 0) +
          (b.verifiedQuotes.length > 0 ? 0.08 : 0);
        return scoreB - scoreA;
      });

    return { rawCount: rawCandidates.length, verified };
  }
}
