import { DEFAULT_CADENCE, localDate, type CadenceSettings, type Platform } from "@autopilot/core";
import { describe, expect, it } from "vitest";
import { moveUpText, planMoveUp, type MoveUpCandidate, type MoveUpContext } from "../move-up.js";
import { slotPicker } from "../next-slot.js";

const TZ = "UTC";
const NOW = new Date("2097-08-12T05:00:00.000Z");
const cadence = (tiktok: number): CadenceSettings => ({ ...DEFAULT_CADENCE, dailyCaps: { ...DEFAULT_CADENCE.dailyCaps, tiktok } });
const ctx = (over: Partial<MoveUpContext> = {}): MoveUpContext => ({ now: NOW, timeZone: TZ, cadence: cadence(2), existing: [], uses: [], families: new Map(), ...over });

/** A backlog as approving makes it: one after the other at the next open time, `perDay` a day. */
function backlog(n: number, perDay = 2, platform: Platform = "tiktok"): MoveUpCandidate[] {
  const pick = slotPicker(cadence(perDay), [], NOW, TZ);
  return Array.from({ length: n }, (_, i) => ({ id: `id-${String(i).padStart(3, "0")}`, mediaId: `m${i}`, platform, scheduledFor: pick.pick(platform)!, title: `Clip ${i}` }));
}
const perDay = (times: string[]) => {
  const out = new Map<string, number>();
  for (const t of times) out.set(localDate(new Date(t), TZ), (out.get(localDate(new Date(t), TZ)) ?? 0) + 1);
  return out;
};

describe("a TikTok backlog", () => {
  it("holds 60 videos at 2 a day (it used to end at 14)", () => {
    const b = backlog(60);
    expect(b.every((c) => c.scheduledFor)).toBe(true);
    expect(Math.max(...perDay(b.map((c) => c.scheduledFor)).values())).toBe(2);
    expect(slotPicker(cadence(2), b, NOW, TZ).pick("tiktok")).toBeNull();
  });
});

describe.each(["instagram", "youtube", "tiktok"] as Platform[])("a backlog on %s", (platform) => {
  const at = (n: number): CadenceSettings => ({ ...DEFAULT_CADENCE, dailyCaps: { ...DEFAULT_CADENCE.dailyCaps, [platform]: n } });
  const queue = (perDay: number, n: number): MoveUpCandidate[] => {
    const pick = slotPicker(at(perDay), [], NOW, TZ);
    return Array.from({ length: n }, (_, i) => ({ id: `q-${String(i).padStart(3, "0")}`, mediaId: `q${i}`, platform, scheduledFor: pick.pick(platform)!, title: "" }));
  };

  it("waits in line well past a week, and closes up when the daily number goes up", () => {
    const b = queue(3, 45); // 15 days at 3 a day
    expect(b.every((c) => c.scheduledFor)).toBe(true);
    expect(Date.parse(b.at(-1)!.scheduledFor)).toBeGreaterThan(NOW.getTime() + 13 * 86_400_000);
    const rows = planMoveUp(b, ctx({ cadence: at(5) }));
    const to = b.map((c) => rows.find((r) => r.id === c.id)?.to ?? c.scheduledFor);
    expect([...to].sort()).toEqual(to);
    expect([...perDay(to).values()]).toEqual(Array(9).fill(5));
  });
});

describe("planMoveUp", () => {
  it("nothing open earlier: nothing to offer", () => {
    expect(planMoveUp(backlog(20), ctx())).toEqual([]);
  });

  it("limit raised from 2 to 4: the backlog closes up, in the same order, never later, under the cap and the gap", () => {
    const b = backlog(20);
    const rows = planMoveUp(b, ctx({ cadence: cadence(4) }));
    const to = b.map((c) => rows.find((r) => r.id === c.id)?.to ?? c.scheduledFor);
    expect([...to].sort()).toEqual(to); // order kept
    to.forEach((t, i) => expect(t <= b[i]!.scheduledFor).toBe(true));
    expect([...perDay(to).values()]).toEqual([4, 4, 4, 4, 4]); // 10 days → 5
    for (let i = 1; i < to.length; i++) expect(Date.parse(to[i]!) - Date.parse(to[i - 1]!)).toBeGreaterThanOrEqual(30 * 60_000);
  });

  it("one post removed: the later ones close the gap", () => {
    const b = backlog(10);
    const rows = planMoveUp(b.filter((_, i) => i !== 2), ctx());
    expect(rows.length).toBeGreaterThan(0);
    const left = b.filter((_, i) => i !== 2).map((c) => rows.find((r) => r.id === c.id)?.to ?? c.scheduledFor);
    expect([...left].sort()).toEqual(left);
    expect([...perDay(left).values()]).toEqual([2, 2, 2, 2, 1]);
  });

  it("other posts keep their times and count: a time he chose, a draft", () => {
    const b = backlog(6);
    const existing = b.slice(0, 2).map((c) => ({ platform: c.platform, scheduledFor: c.scheduledFor })); // day 1 is full with fixed posts
    expect(planMoveUp(b.slice(2), ctx({ existing }))).toEqual([]);
  });

  it("another platform's room is not TikTok's", () => {
    const b = [...backlog(6), ...backlog(6).map((c) => ({ ...c, id: `ig-${c.id}`, platform: "instagram" as Platform }))];
    const rows = planMoveUp(b, ctx());
    expect(new Set(rows.map((r) => r.platform))).toEqual(new Set(["instagram"])); // Instagram allows 6 a day
  });

  it("a post due within the hour is left alone", () => {
    const soon: MoveUpCandidate = { id: "a", mediaId: "a", platform: "tiktok", scheduledFor: new Date(NOW.getTime() + 30 * 60_000).toISOString(), title: "" };
    expect(planMoveUp([soon], ctx())).toEqual([]);
  });

  it("the same video within 90 days of the new time stays put; the others still move", () => {
    const b = backlog(4).slice(2); // day 1 is open
    const at = new Date(NOW.getTime() - 89.5 * 86_400_000).toISOString();
    const uses = [{ id: "old", mediaId: "m2", platform: "tiktok" as Platform, scheduledFor: at, status: "published" }] as MoveUpContext["uses"];
    const rows = planMoveUp(b, ctx({ uses }));
    expect(rows.map((r) => r.id)).toEqual(["id-003"]);
  });

  it("says what can move", () => {
    const rows = planMoveUp(backlog(4).slice(2), ctx());
    expect(moveUpText(rows)).toBe("2 TikTok posts can go out earlier.");
    expect(moveUpText(rows.slice(0, 1))).toBe("1 TikTok post can go out earlier.");
  });

  it("a full 30-day backlog is planned quickly", () => {
    const b = backlog(60);
    const t = performance.now();
    expect(planMoveUp(b, ctx({ cadence: cadence(4) })).length).toBeGreaterThan(50);
    const ms = performance.now() - t;
    console.log(`60 posts: ${Math.round(ms)} ms`);
    expect(ms).toBeLessThan(3000);
  });
});
