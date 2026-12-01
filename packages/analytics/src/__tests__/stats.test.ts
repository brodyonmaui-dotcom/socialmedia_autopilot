import { describe, expect, it } from "vitest";
import { engagementRate, lengthBucket, localHour, median, timeBucket } from "../stats.js";
import { EMPTY_METRICS } from "../types.js";

describe("stats", () => {
  it("median", () => {
    expect(median([])).toBeNull();
    expect(median([5, 1, 3])).toBe(3);
    expect(median([4, 1, 3, 2])).toBe(2.5);
  });

  it("engagement rate uses only reported interactions; no views → n/a", () => {
    expect(engagementRate({ ...EMPTY_METRICS, views: 200, likes: 10, comments: 2, saves: null, shares: 4 })).toBeCloseTo(16 / 200, 12);
    expect(engagementRate({ ...EMPTY_METRICS, views: 200 })).toBeNull();
    expect(engagementRate({ ...EMPTY_METRICS, views: 0, likes: 3 })).toBeNull();
  });

  it("length and time buckets have stable edges", () => {
    expect([null, 14.9, 15, 29.9, 30, 60, 60.1].map(lengthBucket)).toEqual(["unknown", "<15s", "15–30s", "15–30s", "30–60s", "30–60s", ">60s"]);
    expect([4, 5, 10, 11, 13, 14, 17, 18, 21, 22, 0].map(timeBucket)).toEqual([
      "late", "morning", "morning", "midday", "midday", "afternoon", "afternoon", "evening", "evening", "late", "late",
    ]);
    expect(localHour("2026-11-02T16:30:00Z", "UTC")).toBe(16);
    expect(localHour("2026-11-02T16:30:00Z", "Asia/Tokyo")).toBe(1);
  });
});
