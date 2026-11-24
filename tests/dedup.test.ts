import { describe, it, expect } from "vitest";
import { checkEvidenceDeduplication } from "../src/engine/dedup.js";
import type { ExistingMarketEvidence } from "../src/types.js";

const existingSubmission: ExistingMarketEvidence = {
  submissionId: "sub_existing_1",
  marketAddress: "0xabc",
  direction: "YES",
  status: "judged",
  note: "As of 2026-11-20: The Bureau of Labor Statistics reported October US CPI inflation rose to 3.1% year-over-year, above the 2.9% consensus forecast.",
  links: ["https://www.bls.gov/news.release/cpi.nr0.htm?utm_source=feed"],
  createdAt: "2026-11-20T14:00:00Z",
};

describe("Semantic & factual deduplication + anti-self-cancellation guard", () => {
  it("blocks exact canonical URL duplicates even with tracking parameters", async () => {
    const res = await checkEvidenceDeduplication({
      candidateNote: "As of 2026-11-20: Fresh summary of BLS CPI release.",
      candidateLinks: ["https://www.bls.gov/news.release/cpi.nr0.htm/?fbclid=xyz#top"],
      candidateDirection: "YES",
      existingEvidence: [existingSubmission],
      activeMarketStance: "YES",
      similarityThreshold: 0.62,
      blockOpposingStance: true,
    });

    expect(res.isDuplicate).toBe(true);
    expect(res.method).toBe("canonical_url");
    expect(res.matchedSubmissionId).toBe("sub_existing_1");
  });

  it("blocks same-fact duplicates coming from a completely different URL and phrasing", async () => {
    const res = await checkEvidenceDeduplication({
      candidateNote:
        "As of 2026-11-20: Official Bureau of Labor Statistics release confirms CPI inflation climbed to 3.1% in October vs 2.9% expected.",
      candidateLinks: ["https://fred.stlouisfed.org/series/CPIAUCSL"],
      candidateDirection: "YES",
      existingEvidence: [existingSubmission],
      activeMarketStance: "YES",
      similarityThreshold: 0.62,
      blockOpposingStance: true,
    });

    expect(res.isDuplicate).toBe(true);
    expect(["fact_fingerprint", "semantic_similarity"]).toContain(res.method);
  });

  it("blocks opposing-side submissions on the same market to prevent score self-cancellation", async () => {
    const res = await checkEvidenceDeduplication({
      candidateNote:
        "As of 2026-11-23: Federal Reserve Governor speech indicated rates will remain unchanged in December.",
      candidateLinks: ["https://www.federalreserve.gov/newsevents/speech/example.htm"],
      candidateDirection: "NO",
      existingEvidence: [existingSubmission],
      activeMarketStance: "YES",
      similarityThreshold: 0.62,
      blockOpposingStance: true,
    });

    expect(res.isOpposingStance).toBe(true);
    expect(res.method).toBe("opposing_stance");
  });

  it("allows genuinely distinct same-side evidence from an independent primary source", async () => {
    const res = await checkEvidenceDeduplication({
      candidateNote:
        "As of 2026-11-24: Cleveland Fed Inflation Nowcasting model updated November headline PCE projection to 3.4% following crude oil inventory drawdowns.",
      candidateLinks: ["https://www.clevelandfed.org/indicators-and-data/inflation-nowcasting"],
      candidateDirection: "YES",
      existingEvidence: [existingSubmission],
      activeMarketStance: "YES",
      similarityThreshold: 0.62,
      blockOpposingStance: true,
    });

    expect(res.isDuplicate).toBe(false);
    expect(res.isOpposingStance).toBe(false);
    expect(res.method).toBe("none");
  });
});
