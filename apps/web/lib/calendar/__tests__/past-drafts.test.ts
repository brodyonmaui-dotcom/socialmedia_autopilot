import { describe, expect, it } from "vitest";
import { DEFAULT_CADENCE, findCapBreaches, localDate, type CadenceSettings, type ClipSibling, type Platform } from "@autopilot/core";
import {
  instantText,
  isPastDraft,
  movedNote,
  orderPastDrafts,
  PAST_DRAFT_LEAD_MS,
  planPastDraftMoves,
  reachWeeks,
  ROLL_GRACE_MS,
  type PastDraftCandidate,
  type PastDraftPlanContext,
} from "../past-drafts.js";
import { NEXT_SLOT_HORIZON_MS } from "../next-slot.js";

// Pure planner. UTC keeps the arithmetic readable; DEFAULT_CADENCE grid slots are 10:38, 13:00, 16:30, 20:30 and the
// first open time is now + 30 min (12:30) → 13:00 today.
const TZ = "UTC";
const NOW = new Date("2097-08-12T12:00:00.000Z");
const cadence: CadenceSettings = { ...DEFAULT_CADENCE, dailyCaps: { ...DEFAULT_CADENCE.dailyCaps } };
let n = 0;
const uid = () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
const draft = (o: Partial<PastDraftCandidate> = {}): PastDraftCandidate => {
  const id = uid();
  return {
    id,
    batchId: "b0000000-0000-4000-8000-000000000001",
    weekStart: "2097-08-10",
    mediaId: `m-${id}`, // own clip per draft unless a test shares one (same clip twice on a platform = duplicate)
    platform: "tiktok",
    status: "draft",
    scheduledFor: "2097-08-11T10:00:00.000Z",
    title: null,
    caption: "Morning stretch",
    platformPostId: null,
    locked: false,
    ...o,
  };
};
const ctx = (o: Partial<PastDraftPlanContext> = {}): PastDraftPlanContext => ({ now: NOW, timeZone: TZ, cadence, existing: [], uses: [], families: new Map(), ...o });
const usesOf = (cs: PastDraftCandidate[]): ClipSibling[] => cs.map((c) => ({ id: c.id, mediaId: c.mediaId, platform: c.platform, status: c.status, scheduledFor: c.scheduledFor }));

describe("planPastDraftMoves (F30)", () => {
  it("oldest first per platform: the times come back in the drafts' own order, after now + 30 min, within 30 days", () => {
    const a = draft({ platform: "youtube", scheduledFor: "2097-08-11T09:00:00.000Z" });
    const b = draft({ platform: "youtube", scheduledFor: "2097-08-10T09:00:00.000Z" });
    const c = draft({ platform: "youtube", scheduledFor: "2097-08-12T08:00:00.000Z" });
    const rows = planPastDraftMoves([a, b, c], ctx());
    expect(rows.map((r) => r.id)).toEqual([b.id, a.id, c.id]);
    expect(rows.map((r) => r.to)).toEqual(["2097-08-12T13:00:00.000Z", "2097-08-12T16:30:00.000Z", "2097-08-12T20:30:00.000Z"]);
    for (const r of rows) {
      expect(Date.parse(r.to!)).toBeGreaterThanOrEqual(NOW.getTime() + PAST_DRAFT_LEAD_MS);
      expect(Date.parse(r.to!)).toBeLessThan(NOW.getTime() + PAST_DRAFT_LEAD_MS + NEXT_SLOT_HORIZON_MS);
    }
    expect(rows[0]).toMatchObject({ from: "2097-08-10T09:00:00.000Z", title: "Morning stretch" });
    expect(rows[0]!.reason).toBeUndefined();
  });

  it("caps: TikTok (2 a day) spills to the next days, and posts already booked count", () => {
    const drafts = Array.from({ length: 5 }, (_, i) => draft({ scheduledFor: `2097-08-11T0${i}:00:00.000Z` }));
    // Two TikTok posts already on the 13th: that day is full.
    const existing = [
      { platform: "tiktok" as Platform, scheduledFor: "2097-08-13T13:00:00.000Z" },
      { platform: "tiktok" as Platform, scheduledFor: "2097-08-13T16:30:00.000Z" },
    ];
    const rows = planPastDraftMoves(drafts, ctx({ existing }));
    expect(rows.every((r) => r.to)).toBe(true);
    const days = rows.map((r) => localDate(new Date(r.to!), TZ));
    expect(days).toEqual(["2097-08-12", "2097-08-12", "2097-08-14", "2097-08-14", "2097-08-15"]);
    expect(findCapBreaches([...existing, ...rows.map((r) => ({ platform: r.platform, scheduledFor: r.to! }))], cadence, TZ)).toEqual([]);
  });

  it("a series keeps its day order even when Day 11 is the older draft; everything else stays oldest first", () => {
    const day11 = draft({ caption: "Day 11 of the climb", scheduledFor: "2097-08-10T08:00:00.000Z" });
    const other = draft({ caption: "Morning stretch", scheduledFor: "2097-08-10T09:00:00.000Z" });
    const day10 = draft({ caption: "Day 10 of the climb", scheduledFor: "2097-08-11T10:00:00.000Z" });
    const rows = planPastDraftMoves([day10, other, day11], ctx({ cadence: { ...cadence, dailyCaps: { ...cadence.dailyCaps, tiktok: 4 } } }));
    expect(rows.map((r) => r.id)).toEqual([day10.id, other.id, day11.id]);
    expect(Date.parse(rows[0]!.to!)).toBeLessThan(Date.parse(rows[2]!.to!));
    expect(rows[0]!.series).toEqual({ key: "climb", day: 10 });
  });

  it("order is kept per platform even when picks run past the grid into flex times", () => {
    const busy: CadenceSettings = { ...cadence, dailyCaps: { ...cadence.dailyCaps, youtube: 10 } };
    const drafts = Array.from({ length: 40 }, (_, i) => draft({ platform: "youtube", scheduledFor: new Date(NOW.getTime() - (41 - i) * 3_600_000).toISOString() }));
    const rows = planPastDraftMoves(drafts, ctx({ cadence: busy }));
    const placed = rows.filter((r) => r.to);
    expect(placed.length).toBeGreaterThan(32); // more than the 4 grid slots × 8 days: some are flex times
    expect(placed.map((r) => r.id)).toEqual(drafts.slice(0, placed.length).map((d) => d.id));
    for (let i = 1; i < placed.length; i++) expect(Date.parse(placed[i]!.to!)).toBeGreaterThan(Date.parse(placed[i - 1]!.to!));
    expect(findCapBreaches(placed.map((r) => ({ platform: r.platform, scheduledFor: r.to! })), busy, TZ)).toEqual([]);
  });

  it("drafts only: approved, queued, publishing, published, rejected, unknown and failed are never planned; nor future or handed-off drafts", () => {
    const others = ["approved", "queued", "publishing", "published", "rejected", "unknown", "failed"].map((status) => draft({ status }));
    const future = draft({ scheduledFor: "2097-08-12T15:00:00.000Z" });
    const untimed = draft({ scheduledFor: null });
    const handedOff = draft({ platformPostId: "pp-1" });
    const ok = draft();
    const rows = planPastDraftMoves([...others, future, untimed, handedOff, ok], ctx());
    expect(rows.filter((r) => r.to).map((r) => r.id)).toEqual([ok.id]);
    expect(rows.filter((r) => !r.to).every((r) => r.reason === "not-past")).toBe(true);
  });

  it("a locked clip (0019 / 0021) is skipped without taking a slot", () => {
    const locked = draft({ locked: true, scheduledFor: "2097-08-10T08:00:00.000Z" });
    const ok = draft({ scheduledFor: "2097-08-10T09:00:00.000Z" });
    const rows = planPastDraftMoves([locked, ok], ctx());
    expect(rows.find((r) => r.id === locked.id)).toMatchObject({ to: null, reason: "locked" });
    expect(rows.find((r) => r.id === ok.id)!.to).toBe("2097-08-12T13:00:00.000Z");
  });

  it("duplicate guard at the NEW time: the same video already on the platform within 90 days stays, and gives its slot back", () => {
    const dup = draft({ scheduledFor: "2097-08-10T08:00:00.000Z" });
    const ok = draft({ scheduledFor: "2097-08-10T09:00:00.000Z" });
    const posted: ClipSibling = { id: uid(), mediaId: dup.mediaId, platform: "tiktok", status: "published", scheduledFor: "2097-07-30T10:00:00.000Z", publishedAt: "2097-07-30T10:00:00.000Z" };
    const rows = planPastDraftMoves([dup, ok], ctx({ uses: [...usesOf([dup, ok]), posted] }));
    expect(rows.find((r) => r.id === dup.id)).toMatchObject({ to: null, reason: "duplicate" });
    expect(rows.find((r) => r.id === ok.id)!.to).not.toBeNull();
    // Same clip on another platform is fine.
    const yt = draft({ platform: "youtube", mediaId: dup.mediaId });
    expect(planPastDraftMoves([yt], ctx({ uses: [...usesOf([yt]), posted] }))[0]!.to).not.toBeNull();
  });

  it("no open slot in 30 days → no-slot", () => {
    const none: CadenceSettings = { ...cadence, dailyCaps: { ...cadence.dailyCaps, tiktok: 0 } };
    expect(planPastDraftMoves([draft()], ctx({ cadence: none }))[0]).toMatchObject({ to: null, reason: "no-slot" });
  });

  it("the auto-roll grace: only drafts MORE than 15 min past", () => {
    const ten = draft({ scheduledFor: new Date(NOW.getTime() - 10 * 60_000).toISOString() });
    const twenty = draft({ scheduledFor: new Date(NOW.getTime() - 20 * 60_000).toISOString() });
    const rows = planPastDraftMoves([ten, twenty], ctx({ graceMs: ROLL_GRACE_MS }));
    expect(rows.find((r) => r.id === ten.id)!.reason).toBe("not-past");
    expect(rows.find((r) => r.id === twenty.id)!.to).not.toBeNull();
    expect(isPastDraft(ten, NOW)).toBe(true); // the calendar's fix works at once
    expect(isPastDraft({ ...ten, scheduledFor: new Date(NOW.getTime() - ROLL_GRACE_MS).toISOString() }, NOW, ROLL_GRACE_MS)).toBe(false);
  });
});

describe("orderPastDrafts", () => {
  it("is stable for ties (platform, then id) and never reorders across series keys", () => {
    const at = "2097-08-10T08:00:00.000Z";
    const rows = [
      { id: "b", platform: "youtube" as Platform, scheduledFor: at, series: null },
      { id: "a", platform: "youtube" as Platform, scheduledFor: at, series: null },
      { id: "c", platform: "instagram" as Platform, scheduledFor: at, series: null },
    ];
    expect(orderPastDrafts(rows).map((r) => r.id)).toEqual(["c", "a", "b"]);
  });
});

describe("view text", () => {
  it("12-hour times with the platform name", () => {
    expect(instantText("2097-08-12T13:00:00.000Z", TZ)).toBe("Mon, Aug 12 · 1:00 PM");
    const row = { id: "x", platform: "tiktok" as Platform, mediaId: "m", batchId: "b", weekStart: "2097-08-10", from: "2097-08-10T08:00:00.000Z", series: null, title: "t" };
    expect(movedNote([{ ...row, to: "2097-08-12T13:00:00.000Z" }], TZ)).toBe("Moved TikTok to Mon, Aug 12 · 1:00 PM. It's still a draft: approve it when you're happy.");
    expect(movedNote([{ ...row, to: "2097-08-12T13:00:00.000Z" }, { ...row, id: "y", to: "2097-08-12T16:30:00.000Z" }, { ...row, id: "z", to: null, reason: "no-slot" }], TZ)).toBe(
      "Moved 2 drafts to the next open slots. They're still drafts: approve them when you're happy. 1 stayed: no open slot in the next 30 days.",
    );
    expect(movedNote([{ ...row, to: null, reason: "duplicate" }], TZ)).toMatch(/^Nothing moved\. 1 stayed: this video/);
  });

  it("reachWeeks covers a day before now to a day past the horizon, as Mondays", () => {
    const weeks = reachWeeks(NOW, TZ);
    expect(weeks[0]).toBe("2097-08-05"); // Sun Aug 11 (a day before Mon Aug 12) is in the week of Mon Aug 5
    expect(weeks).toContain("2097-08-12");
    expect(weeks.at(-1)).toBe("2097-09-09");
    expect(weeks.every((w) => new Date(`${w}T00:00:00Z`).getUTCDay() === 1)).toBe(true);
  });
});
