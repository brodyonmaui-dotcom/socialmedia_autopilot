import { describe, expect, it } from "vitest";
import { daily, judgePost, latest, type IgPoint, type IgPost } from "../ig-posts.js";

const now = new Date("2026-12-20T12:00:00Z");
const pt = (ageH: number, views: number | null, over: Partial<IgPoint> = {}): IgPoint => ({ ageH, views, reach: null, likes: null, comments: null, saves: null, shares: null, avgWatchS: null, skippedPct: null, ...over });
const post = (id: string, points: IgPoint[], over: Partial<IgPost> = {}): IgPost => ({ itemId: id, mediaId: id, title: id, caption: "", postedAt: "2026-12-10T12:00:00Z", url: null, trial: true, refused: false, durationS: 10, points, ...over });
const usual = [100, 120, 80, 100, 90].map((v, i) => post(`o${i}`, [pt(25, v, { skippedPct: 50 })]));

describe("a posted reel's numbers", () => {
  it("one point a day: the later one, keeping what only the other source had; nothing before it was posted", () => {
    expect(daily([pt(30, 140), pt(25, 120, { skippedPct: 55 }), pt(-2, 9), pt(73, 200), pt(50, null)]).map((p) => [p.ageH, p.views, p.skippedPct])).toEqual([[30, 140, 55], [73, 200, null]]);
    expect(latest(post("a", [pt(25, 120, { skippedPct: 55 }), pt(73, 200)]))).toMatchObject({ views: 200, skippedPct: 55 });
  });

  it("compares the first day with the first day of his other trials, not with regular reels or older totals", () => {
    const strong = judgePost(post("a", [pt(26, 260), pt(200, 900)]), usual, now);
    expect(strong).toMatchObject({ verdict: "strong", times: 2.6 });
    expect(strong.text).toContain("Share it with everyone");
    expect(judgePost(post("a", [pt(26, 100)]), usual, now).verdict).toBe("usual");
    expect(judgePost(post("a", [pt(26, 40, { skippedPct: 65 })]), usual, now)).toMatchObject({ verdict: "weak", hint: expect.stringContaining("65%, usually 50%") });
    expect(judgePost(post("a", [pt(26, 40)], { trial: false }), usual, now).verdict).toBe("early");
  });

  it("says when it can't tell: no numbers yet, none ever, too few to compare", () => {
    expect(judgePost(post("a", [], { postedAt: "2026-12-20T01:00:00Z" }), usual, now).verdict).toBe("waiting");
    expect(judgePost(post("a", []), usual, now).verdict).toBe("none");
    expect(judgePost(post("a", [pt(26, 40)]), usual.slice(0, 4), now).verdict).toBe("early");
    expect(judgePost(post("a", [pt(150, 40)]), usual, now).verdict).toBe("early"); // first read a week late
  });
});
