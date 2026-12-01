import { describe, expect, it } from "vitest";
import { fmtForYou, limitingBanner, reachRow, reachRows } from "../reach.js";

const now = new Date("2026-12-10T12:00:00Z");
const row = (id: string, hoursAgo: number, metrics: unknown) => ({ id, scheduled_for: new Date(now.getTime() - hoursAgo * 3600_000), metrics });

describe("TikTok reach check", () => {
  it("flags For You under 5 % only after 48 h and only when reported", () => {
    expect(reachRow(row("a", 60, { views: 12, forYouShare: 0.01 }), now).noForYou).toBe(true);
    expect(reachRow(row("b", 60, { views: 900, forYouShare: 0.4 }), now).noForYou).toBe(false);
    expect(reachRow(row("c", 10, { views: 3, forYouShare: 0 }), now).noForYou).toBe(false); // too fresh
    expect(reachRow(row("d", 100, { views: 3 }), now)).toMatchObject({ forYouShare: null, noForYou: false }); // not reported ≠ 0 %
    expect(reachRow(row("e", 100, null), now)).toMatchObject({ views: null, noForYou: false });
  });

  it("banner needs 3 of the newest 5", () => {
    const bad = { forYouShare: 0.01 };
    const ok = { forYouShare: 0.5 };
    const mk = (ms: unknown[]) => reachRows(ms.map((m, i) => row(`p${i}`, 60 + i, m)), now);
    expect(limitingBanner(mk([bad, bad, ok, ok, bad, bad]))).toBe(true);
    expect(limitingBanner(mk([bad, bad, ok, ok, ok, bad, bad]))).toBe(false); // only 2 in the newest 5
    expect(limitingBanner(mk([bad, bad, null, null, null]))).toBe(false);
  });

  it("formats the share", () => {
    expect(fmtForYou(0.042)).toBe("4%");
    expect(fmtForYou(null)).toBe("Not reported");
  });
});
