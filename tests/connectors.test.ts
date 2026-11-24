import { describe, it, expect } from "vitest";
import {
  CryptoMarketFeedsAdapter,
  DefiLlamaCryptoAdapter,
  FredMacroAdapter,
  MultiSourceHarvester,
  parseTreasuryYieldCurveXml,
  PolymarketGammaAdapter,
  UsTreasuryAdapter,
} from "../src/engine/harvester.js";
import type { CompetitionMarket } from "../src/types.js";

function makeMarket(overrides: Partial<CompetitionMarket>): CompetitionMarket {
  return {
    address: "0x1000000000000000000000000000000000000001",
    question: "Sample question?",
    status: "open",
    yesProbability: 0.52,
    noProbability: 0.48,
    forecasterYesProbability: 0.5,
    evidenceCutoffAt: "2026-12-10T17:00:00Z",
    closeAt: "2026-12-15T00:00:00Z",
    createdAt: "2026-11-24T00:00:00Z",
    category: "economics",
    description: null,
    resolutionCriteria: null,
    dataSources: [],
    judgementPotRemainingUsdc: 40,
    submissionCount: 0,
    raw: {
      address: "0x1000000000000000000000000000000000000001",
      question: "Sample question?",
      status: "open",
      odds: { yes: 0.52, no: 0.48 },
      evidenceCutoffAt: "2026-12-10T17:00:00Z",
    },
    ...overrides,
  };
}

describe("Multi-source zero-key primary evidence connectors", () => {
  it("extracts FRED CSV numeric deltas, exact UTC timestamps, and Federal Reserve RSS releases", async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("fredgraph.csv?id=FEDFUNDS")) {
        return new Response(
          "observation_date,FEDFUNDS\n2026-09-01,4.50\n2026-10-01,4.25\n",
          { status: 200, headers: { "content-type": "text/csv" } },
        );
      }
      if (url.includes("press_monetary.xml")) {
        return new Response(
          `<?xml version="1.0" encoding="utf-8"?>
           <rss version="2.0"><channel>
             <item>
               <title>Federal Reserve issues FOMC statement</title>
               <link>https://www.federalreserve.gov/newsevents/pressreleases/monetary20261105a.htm</link>
               <pubDate>Thu, 05 Nov 2026 19:00:00 GMT</pubDate>
             </item>
           </channel></rss>`,
          { status: 200, headers: { "content-type": "application/xml" } },
        );
      }
      if (url.includes("monetary20261105a.htm")) {
        return new Response(
          "<html><body><p>On November 5, 2026, the Federal Reserve lowered the target range for the federal funds rate by 25 basis points to 4.25 to 4.50 percent.</p></body></html>",
          { status: 200, headers: { "content-type": "text/html" } },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const harvester = new MultiSourceHarvester({
      userAgent: "TestAgent/1.1",
      timeoutMs: 5000,
      maxSourcesPerMarket: 6,
      adapters: [new FredMacroAdapter()],
      fetchFn: mockFetch,
    });

    const market = makeMarket({
      question: "Will the US Effective Federal Funds Rate stay above 3.0% before December 15, 2026?",
      category: "economics",
    });

    const { verified } = await harvester.harvestAndVerify(market);
    expect(verified.length).toBe(2);

    const fred = verified.find((s) => s.canonicalUrl.includes("fred.stlouisfed.org"));
    expect(fred).toBeDefined();
    expect(fred!.structuredMetrics[0]?.numericValue).toBeCloseTo(4.25, 4);
    expect(fred!.structuredMetrics[0]?.previousValue).toBeCloseTo(4.5, 4);
    expect(fred!.structuredMetrics[0]?.delta).toBeCloseTo(-0.25, 4);
    expect(fred!.structuredMetrics[0]?.observedAtUtc).toBe("2026-10-01T00:00:00Z");

    const fed = verified.find((s) => s.canonicalUrl.includes("federalreserve.gov"));
    expect(fed).toBeDefined();
    expect(fed!.publishedAt).toBe("2026-11-05T19:00:00.000Z");
  });

  it("extracts U.S. Treasury Fiscal Data JSON debt deltas, average rates, and parses Treasury XML yield curve", async () => {
    const sampleXml = `<?xml version="1.0" encoding="utf-8"?>
      <feed>
        <entry>
          <d:NEW_DATE>2026-11-19T00:00:00</d:NEW_DATE>
          <d:BC_2YEAR>4.10</d:BC_2YEAR>
          <d:BC_10YEAR>4.35</d:BC_10YEAR>
        </entry>
        <entry>
          <d:NEW_DATE>2026-11-20T00:00:00</d:NEW_DATE>
          <d:BC_2YEAR>4.15</d:BC_2YEAR>
          <d:BC_10YEAR>4.42</d:BC_10YEAR>
        </entry>
      </feed>`;
    const parsedXml = parseTreasuryYieldCurveXml(sampleXml);
    expect(parsedXml).not.toBeNull();
    expect(parsedXml!.observedAtUtc).toBe("2026-11-20T00:00:00Z");
    expect(parsedXml!.metrics[0]?.numericValue).toBeCloseTo(4.42, 4);
    expect(parsedXml!.metrics[0]?.delta).toBeCloseTo(0.07, 4);

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("debt_to_penny")) {
        return new Response(
          JSON.stringify({
            data: [
              {
                record_date: "2026-11-20",
                tot_pub_debt_out_amt: "40710417158680.15",
                debt_held_public_amt: "32901198701800.97",
              },
              {
                record_date: "2026-11-19",
                tot_pub_debt_out_amt: "40695417158680.15",
                debt_held_public_amt: "32891198701800.97",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("avg_interest_rates")) {
        return new Response(
          JSON.stringify({
            data: [
              {
                record_date: "2026-10-31",
                security_desc: "Treasury Bills",
                avg_interest_rate_amt: "4.014",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const harvester = new MultiSourceHarvester({
      userAgent: "TestAgent/1.1",
      timeoutMs: 5000,
      maxSourcesPerMarket: 6,
      adapters: [new UsTreasuryAdapter()],
      fetchFn: mockFetch,
    });

    const market = makeMarket({
      question: "Will total U.S. public debt exceed $35 trillion on Treasury Fiscal Data?",
      category: "economics",
    });
    const { verified } = await harvester.harvestAndVerify(market);
    expect(verified.length).toBeGreaterThanOrEqual(1);
    const debt = verified.find((s) => s.canonicalUrl.includes("debt_to_penny"));
    expect(debt).toBeDefined();
    expect(debt!.structuredMetrics[0]?.numericValue).toBeCloseTo(40_710_417_158_680.15, 0);
    expect(debt!.structuredMetrics[0]?.delta).toBeCloseTo(15_000_000_000, 0);
    expect(debt!.structuredMetrics[0]?.observedAtUtc).toBe("2026-11-20T00:00:00Z");
  });

  it("extracts DeFiLlama chain TVL deltas, protocol TVL, stablecoin supply deltas, and yields APY", async () => {
    const nowSec = Math.floor(Date.parse("2026-11-24T00:00:00Z") / 1000);
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/v2/historicalChainTvl/Ethereum")) {
        return new Response(
          JSON.stringify([
            { date: nowSec - 86400 * 7, tvl: 58_000_000_000 },
            { date: nowSec - 86400 * 6, tvl: 58_500_000_000 },
            { date: nowSec - 86400 * 5, tvl: 59_000_000_000 },
            { date: nowSec - 86400 * 4, tvl: 59_500_000_000 },
            { date: nowSec - 86400 * 3, tvl: 60_000_000_000 },
            { date: nowSec - 86400 * 2, tvl: 60_200_000_000 },
            { date: nowSec - 86400, tvl: 60_500_000_000 },
            { date: nowSec, tvl: 62_000_000_000 },
          ]),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/tvl/lido")) {
        return new Response("22450000000", {
          status: 200,
          headers: { "content-type": "text/plain" },
        });
      }
      if (url.includes("stablecoins.llama.fi")) {
        return new Response(
          JSON.stringify({
            peggedAssets: [
              {
                name: "Tether",
                symbol: "USDT",
                pegType: "peggedUSD",
                price: 1.0001,
                circulating: { peggedUSD: 140_000_000_000 },
                circulatingPrevDay: { peggedUSD: 139_500_000_000 },
                circulatingPrevWeek: { peggedUSD: 138_000_000_000 },
              },
              {
                name: "USD Coin",
                symbol: "USDC",
                pegType: "peggedUSD",
                price: 1.0,
                circulating: { peggedUSD: 60_000_000_000 },
                circulatingPrevDay: { peggedUSD: 59_500_000_000 },
                circulatingPrevWeek: { peggedUSD: 58_000_000_000 },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("yields.llama.fi/chart/")) {
        return new Response(
          JSON.stringify({
            data: [
              { timestamp: "2026-11-23T09:00:00.000Z", tvlUsd: 16_300_000_000, apy: 2.21 },
              { timestamp: "2026-11-24T09:00:00.000Z", tvlUsd: 16_500_000_000, apy: 2.28 },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const harvester = new MultiSourceHarvester({
      userAgent: "TestAgent/1.1",
      timeoutMs: 5000,
      maxSourcesPerMarket: 6,
      adapters: [new DefiLlamaCryptoAdapter()],
      fetchFn: mockFetch,
    });

    const ethMarket = makeMarket({
      question: "Will Ethereum DeFi TVL and Lido stETH staking yield APY stay elevated?",
      category: "crypto",
    });
    const { verified } = await harvester.harvestAndVerify(ethMarket);
    expect(verified.length).toBe(3);

    const chainSrc = verified.find((s) => s.canonicalUrl.includes("historicalChainTvl/Ethereum"));
    expect(chainSrc?.structuredMetrics[0]?.delta).toBeCloseTo(1_500_000_000, 0);
    expect(chainSrc?.structuredMetrics[0]?.observedAtUtc).toBe("2026-11-24T00:00:00.000Z");

    const yieldSrc = verified.find((s) => s.canonicalUrl.includes("yields.llama.fi/chart/"));
    expect(yieldSrc?.structuredMetrics[0]?.numericValue).toBeCloseTo(2.28, 3);
    expect(yieldSrc?.structuredMetrics[0]?.delta).toBeCloseTo(0.07, 3);

    const stableMarket = makeMarket({
      question: "Will total USD stablecoin circulating supply exceed $180 billion?",
      category: "crypto",
    });
    const stableRes = await harvester.harvestAndVerify(stableMarket);
    expect(stableRes.verified).toHaveLength(1);
    expect(stableRes.verified[0]!.structuredMetrics[0]?.numericValue).toBeCloseTo(200_000_000_000, 0);
    expect(stableRes.verified[0]!.structuredMetrics[0]?.delta).toBeCloseTo(1_000_000_000, 0);
  });

  it("extracts Binance, CoinGecko, Hyperliquid POST (with judge excerpt attachment), and Polymarket Gamma odds", async () => {
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("api.binance.com/api/v3/ticker/24hr")) {
        return new Response(
          JSON.stringify({
            symbol: "BTCUSDT",
            lastPrice: "61250.00",
            prevClosePrice: "60000.00",
            priceChange: "1250.00",
            priceChangePercent: "2.083",
            quoteVolume: "3200000000",
            closeTime: Date.parse("2026-11-24T09:30:00Z"),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("api.coingecko.com/api/v3/simple/price")) {
        return new Response(
          JSON.stringify({
            bitcoin: {
              usd: 61210,
              usd_24h_change: 2.02,
              last_updated_at: Math.floor(Date.parse("2026-11-24T09:29:00Z") / 1000),
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("api.hyperliquid.xyz/info") && init?.method === "POST") {
        return new Response(
          JSON.stringify([
            { universe: [{ name: "BTC" }, { name: "ETH" }] },
            [
              {
                markPx: "61260.5",
                oraclePx: "61255.0",
                prevDayPx: "60050.0",
                funding: "0.0000125",
                openInterest: "38120.5",
                dayNtlVlm: "4850000000",
              },
              { markPx: "1720.0", prevDayPx: "1700.0" },
            ],
          ]),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("gamma-api.polymarket.com/public-search")) {
        return new Response(
          JSON.stringify({
            events: [
              {
                title: "Bitcoin price in November 2026",
                markets: [
                  {
                    question: "Will Bitcoin reach $70,000 before December 2026?",
                    slug: "bitcoin-reach-70k-nov-2026",
                    closed: false,
                    outcomes: '["Yes", "No"]',
                    outcomePrices: '["0.38", "0.62"]',
                    volume24hr: 1_850_000,
                    oneDayPriceChange: 0.045,
                    updatedAt: "2026-11-24T09:20:00Z",
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("gamma-api.polymarket.com/markets?slug=bitcoin-reach-70k-nov-2026")) {
        return new Response(
          JSON.stringify([
            {
              question: "Will Bitcoin reach $70,000 before December 2026?",
              slug: "bitcoin-reach-70k-nov-2026",
              outcomes: '["Yes", "No"]',
              outcomePrices: '["0.38", "0.62"]',
              volume24hr: 1_850_000,
              oneDayPriceChange: 0.045,
              updatedAt: "2026-11-24T09:20:00Z",
            },
          ]),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const harvester = new MultiSourceHarvester({
      userAgent: "TestAgent/1.1",
      timeoutMs: 5000,
      maxSourcesPerMarket: 6,
      adapters: [new CryptoMarketFeedsAdapter(), new PolymarketGammaAdapter()],
      fetchFn: mockFetch,
    });

    const btcMarket = makeMarket({
      question: "Will Bitcoin spot price trade above $50,000 USD before December 2026?",
      category: "crypto",
    });

    const { verified } = await harvester.harvestAndVerify(btcMarket);
    expect(verified.length).toBe(4);

    const binance = verified.find((s) => s.canonicalUrl.includes("api.binance.com"));
    expect(binance?.structuredMetrics[0]?.numericValue).toBeCloseTo(61250, 2);
    expect(binance?.structuredMetrics[0]?.delta).toBeCloseTo(1250, 2);
    expect(binance?.structuredMetrics[0]?.observedAtUtc).toBe("2026-11-24T09:30:00.000Z");

    const hl = verified.find((s) => s.canonicalUrl.includes("api.hyperliquid.xyz"));
    expect(hl?.structuredMetrics[0]?.numericValue).toBeCloseTo(61260.5, 2);
    expect(hl?.judgeFetchability.fetchable).toBe(false);
    expect(hl?.judgeFetchability.needsExcerptAndAttachment).toBe(true);
    expect(hl?.attachmentCandidate).not.toBeNull();

    const pm = verified.find((s) => s.canonicalUrl.includes("gamma-api.polymarket.com"));
    expect(pm?.canonicalUrl).toBe(
      "https://gamma-api.polymarket.com/markets?slug=bitcoin-reach-70k-nov-2026",
    );
    expect(pm?.structuredMetrics[0]?.numericValue).toBeCloseTo(38, 1);
    expect(pm?.structuredMetrics[0]?.delta).toBeCloseTo(4.5, 2);
  });

  it("rejects off-topic Polymarket Gamma matches that only share generic calendar/boilerplate terms", async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("gamma-api.polymarket.com/public-search")) {
        return new Response(
          JSON.stringify({
            events: [
              {
                title: "US x Iran ceasefire",
                markets: [
                  {
                    question: "US x Iran effective ceasefire by December 31, 2026?",
                    slug: "us-x-iran-effective-ceasefire-by-december-31-2026",
                    closed: false,
                    outcomes: '["Yes", "No"]',
                    outcomePrices: '["0.22", "0.78"]',
                    volume24hr: 500_000,
                    updatedAt: "2026-11-24T09:00:00Z",
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const harvester = new MultiSourceHarvester({
      userAgent: "TestAgent/1.1",
      timeoutMs: 4000,
      maxSourcesPerMarket: 4,
      adapters: [new PolymarketGammaAdapter()],
      fetchFn: mockFetch,
    });

    const fedMarket = makeMarket({
      question: "Will the US Effective Federal Funds Rate stay above 2.5% before December 15, 2026?",
      category: "economics",
    });

    const { verified } = await harvester.harvestAndVerify(fedMarket);
    expect(verified).toHaveLength(0);
  });
});
