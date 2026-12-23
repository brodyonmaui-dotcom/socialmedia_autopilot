import pg from "pg";
import { describe, expect, it } from "vitest";
import type { AccountPostRecord } from "@autopilot/analytics";
import { loadPerformance, performanceView, resultsFor } from "../performance.js";

let n = 0;
const post = (views: number | null, over: Partial<AccountPostRecord> = {}): AccountPostRecord => ({
  id: `p${++n}`,
  platform: "instagram",
  platformPostId: `x${n}`,
  permalink: "https://example.invalid/p",
  kind: "reels",
  caption: `line ${n}\nmore words`,
  title: null,
  publishedAt: "2026-11-14T18:00:00Z",
  durationS: 20,
  batchItemId: null,
  mediaId: null,
  matchedBy: null,
  pillar: null,
  capturedAt: views == null ? null : "2026-11-16T00:00:00Z",
  ...over,
  metrics: views == null ? null : { views, likes: 8, comments: 1, shares: 1, saves: null, reach: null, avgWatchS: 6.44 },
});

describe("what worked, for the editing session", () => {
  it("compares inside one platform, best first, and leaves posts without numbers out", () => {
    const v = performanceView([post(100), post(300, { mediaId: "m1", caption: null, title: "The good one" }), post(100), post(null), post(9000, { platform: "youtube" })], { days: 180 });
    expect(v.platforms.map((p) => [p.platform, p.posts, p.medianViews])).toEqual([
      ["instagram", 3, 100],
      ["youtube", 1, 9000],
    ]);
    expect(v.platforms[0]!.best[0]).toEqual({ mediaId: "m1", hook: "The good one", day: "2026-11-14", durationS: 20, views: 300, timesMedian: 3, engagementPct: 3.3, shares: 1, saves: null, avgWatchS: 6.4, skippedPct: null });
    expect(v.findings).toEqual([]); // five posts prove nothing
    expect(JSON.stringify(v)).not.toContain("https:");
  });

  it("says what made a difference once both sides have enough posts", () => {
    const v = performanceView([...Array.from({ length: 6 }, () => post(500, { durationS: 10 })), ...Array.from({ length: 6 }, () => post(100, { durationS: 45 }))], { days: 180 });
    expect(v.findings.join(" ")).toMatch(/Instagram: clips under 15 s got 5\.0× the median views/);
    expect(v.platforms[0]!.best).toHaveLength(5);
  });

  it("finds how one of the app's videos did, per platform", () => {
    const posts = [post(10, { mediaId: "m1" }), post(20, { mediaId: "m1", platform: "youtube" }), post(null, { mediaId: "m1", platform: "tiktok" }), post(5)];
    expect(resultsFor(posts, "m1").map((r) => [r.platform, r.views])).toEqual([
      ["instagram", 10],
      ["youtube", 20],
    ]);
    expect(resultsFor(posts, null)).toEqual([]);
  });

  it("how long people stayed goes with it: watch time, and who was gone within 3 seconds", () => {
    const mine = post(300, { mediaId: "m1", batchItemId: "b1" });
    const skips = new Map([["b1", 41]]);
    expect(resultsFor([mine], "m1", skips)[0]).toMatchObject({ avgWatchS: 6.4, skippedPct: 41 });
    expect(performanceView([mine, post(100)], { days: 180, skips }).platforms[0]!.best.map((b) => b.skippedPct)).toEqual([41, null]);
  });
});

describe.skipIf(!process.env.DATABASE_URL)("skip rates (db)", () => {
  it("reads the numbers without tripping over posts that have none", async () => {
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    try {
      const r = await loadPerformance(pool, {});
      for (const v of r.skips.values()) expect(Number.isInteger(v)).toBe(true);
    } finally {
      await pool.end();
    }
  });
});
