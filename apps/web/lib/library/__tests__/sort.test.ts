import { describe, expect, it } from "vitest";
import { suggestPosted, type HandPost, type SortClip } from "../sort.js";

const day = (d: number, h = 12) => new Date(Date.UTC(2026, 10, d, h)).toISOString();
const clip = (id: string, durationS: number | null, d: number): SortClip => ({ id, durationS, at: day(d) });
const post = (id: string, durationS: number | null, d: number, platform: HandPost["platform"] = "instagram"): HandPost => ({ id, platform, publishedAt: day(d, 18), durationS, permalink: `https://example.invalid/p/${id}` });

describe("suggestPosted (Sort your library pre-ticks)", () => {
  it("duration within ±0.3 s and date within ±3 days → pre-ticked", () => {
    const m = suggestPosted([clip("a", 30.0, 10)], [post("p", 30.25, 12)]);
    expect(m.get("a")).toEqual([{ platform: "instagram", publishedAt: day(12, 18), permalink: "https://example.invalid/p/p" }]);
  });
  it("outside either window → nothing", () => {
    expect(suggestPosted([clip("a", 30, 10)], [post("p", 30.4, 10)]).size).toBe(0);
    expect(suggestPosted([clip("a", 30, 1)], [post("p", 30, 10)]).size).toBe(0);
  });
  it("the closest duration wins; a tie pre-ticks neither", () => {
    expect([...suggestPosted([clip("a", 30.2, 10), clip("b", 30.0, 10)], [post("p", 30.02, 10)]).keys()]).toEqual(["b"]);
    expect(suggestPosted([clip("a", 30.0, 10), clip("b", 30.04, 10)], [post("p", 30.02, 10)]).size).toBe(0);
  });
  it("no duration on either side → no match", () => {
    expect(suggestPosted([clip("a", null, 10)], [post("p", 30, 10)]).size).toBe(0);
    expect(suggestPosted([clip("a", 30, 10)], [post("p", null, 10)]).size).toBe(0);
  });
  it("one clip collects hints from several platforms", () => {
    const m = suggestPosted([clip("a", 42, 10)], [post("ig", 42.1, 11), post("tt", 41.9, 12, "tiktok")]);
    expect(m.get("a")?.map((h) => h.platform)).toEqual(["instagram", "tiktok"]);
  });
});
