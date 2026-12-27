import { describe, expect, it, vi } from "vitest";
import { DEFAULT_CADENCE, type CadenceSettings, type ClipSibling, type Platform } from "@autopilot/core";
import * as web from "../../../web/lib/calendar/past-drafts.js";
import { slotPicker as webSlotPicker } from "../../../web/lib/calendar/next-slot.js";
import {
  formatRollLine,
  NEXT_SLOT_HORIZON_MS,
  PAST_DRAFT_LEAD_MS,
  planPastDraftMoves,
  reachWeeks,
  registerRollPastDraftsJob,
  ROLL_GRACE_MS,
  ROLL_NO_TZ_LINE,
  rolledMessage,
  rollPastDraftsEnabled,
  runRollPastDraftsOnce,
  slotPicker,
  type PastDraftCandidate,
} from "../jobs/roll-past-drafts.js";

const TZ = "UTC";
const NOW = new Date("2097-08-12T12:00:00.000Z");
const PLATS: Platform[] = ["instagram", "youtube", "tiktok", "snapchat"];
const STATUSES = ["draft", "draft", "draft", "draft", "approved", "queued", "published", "rejected", "unknown", "failed"];

/** Deterministic pseudo-random inputs (no extra dependency). */
function rng(seed: number) {
  let s = seed;
  return () => (s = (s * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
}

describe("roll-past-drafts: the worker copy plans exactly like the calendar's fix (parity)", () => {
  it("same constants", () => {
    expect(PAST_DRAFT_LEAD_MS).toBe(web.PAST_DRAFT_LEAD_MS);
    expect(ROLL_GRACE_MS).toBe(web.ROLL_GRACE_MS);
    expect(reachWeeks(NOW, TZ)).toEqual(web.reachWeeks(NOW, TZ));
    expect(NEXT_SLOT_HORIZON_MS).toBe(30 * 86_400_000);
  });

  it("same picks for the same posts", () => {
    const existing = [{ platform: "tiktok" as Platform, scheduledFor: "2097-08-12T13:00:00.000Z" }];
    const a = slotPicker(DEFAULT_CADENCE, existing, NOW, TZ);
    const b = webSlotPicker(DEFAULT_CADENCE, existing, NOW, TZ);
    for (const p of ["tiktok", "tiktok", "youtube", "instagram", "tiktok"] as Platform[]) expect(a.pick(p)).toBe(b.pick(p));
  });

  it("same plan on 40 random mixes (statuses, platforms, series, caps, locks, duplicates, grace)", () => {
    const seen = new Map<string, number>();
    for (let run = 0; run < 40; run++) {
      const rand = rng(run + 1);
      const cadence: CadenceSettings = { ...DEFAULT_CADENCE, dailyCaps: { instagram: 1 + Math.floor(rand() * 4), youtube: 1 + Math.floor(rand() * 4), tiktok: Math.floor(rand() * 3), snapchat: 1 } }; // TikTok 0 in some runs: no-slot
      const media = Array.from({ length: 6 }, (_, i) => `m${i}`);
      const candidates: PastDraftCandidate[] = Array.from({ length: 4 + Math.floor(rand() * 14) }, (_, i) => ({
        id: `00000000-0000-4000-8000-${String(run * 100 + i).padStart(12, "0")}`,
        batchId: "b",
        weekStart: "2097-08-05",
        mediaId: media[Math.floor(rand() * media.length)]!,
        platform: PLATS[Math.floor(rand() * PLATS.length)]!,
        status: STATUSES[Math.floor(rand() * STATUSES.length)]!,
        scheduledFor: rand() < 0.05 ? null : new Date(NOW.getTime() - (rand() * 72 - 6) * 3_600_000).toISOString(),
        title: null,
        caption: rand() < 0.4 ? `Day ${1 + Math.floor(rand() * 9)} of the climb` : "Morning stretch",
        platformPostId: rand() < 0.05 ? "pp" : null,
        locked: rand() < 0.1,
      }));
      const existing = Array.from({ length: Math.floor(rand() * 10) }, () => ({ platform: PLATS[Math.floor(rand() * 3)]!, scheduledFor: new Date(NOW.getTime() + rand() * 6 * 86_400_000).toISOString() }));
      const uses: ClipSibling[] = [
        ...candidates.map((c) => ({ id: c.id, mediaId: c.mediaId, platform: c.platform, status: c.status, scheduledFor: c.scheduledFor })),
        ...(rand() < 0.5 ? [{ id: "posted", mediaId: "m0", platform: "tiktok" as Platform, status: "published", scheduledFor: "2097-08-01T10:00:00.000Z", publishedAt: "2097-08-01T10:00:00.000Z" }] : []),
      ];
      const ctx = { now: NOW, timeZone: TZ, cadence, existing, uses, families: new Map(), graceMs: rand() < 0.5 ? ROLL_GRACE_MS : 0 };
      const plan = planPastDraftMoves(candidates, ctx);
      expect(plan, `run ${run}`).toEqual(web.planPastDraftMoves(candidates, ctx));
      for (const r of plan) seen.set(r.to ? "moved" : r.reason!, (seen.get(r.to ? "moved" : r.reason!) ?? 0) + 1);
    }
    // The mixes really exercise every outcome.
    for (const k of ["moved", "not-past", "locked", "duplicate", "no-slot"]) expect(seen.get(k) ?? 0, k).toBeGreaterThan(0);
  });
});

describe("roll-past-drafts: text and wiring", () => {
  it("the alert is counts only and says they are still drafts", () => {
    expect(rolledMessage(6, {})).toBe("Moved 6 drafts you hadn't approved to the next open slots. They're still drafts: approve them in the calendar.");
    expect(rolledMessage(1, { locked: 1, "not-past": 2 })).toBe(
      "Moved 1 draft you hadn't approved to the next open slots. It's still a draft: approve it in the calendar. 1 stayed: 1 the clip is already posted, archived or a raw take.",
    );
    expect(formatRollLine({ found: 7, moved: 6, stayed: { "no-slot": 1 }, alertRaised: true, skipped: null })).toBe("[roll-past-drafts] found 7 · moved 6 · stayed no-slot 1 · alert raised");
  });

  it("on unless the setting is exactly false", async () => {
    const q = (value: unknown) => ({ query: vi.fn(async () => ({ rows: value === undefined ? [] : [{ value }] })) });
    expect(await rollPastDraftsEnabled(q(undefined))).toBe(true);
    expect(await rollPastDraftsEnabled(q(true))).toBe(true);
    expect(await rollPastDraftsEnabled(q({}))).toBe(true);
    expect(await rollPastDraftsEnabled(q(false))).toBe(false);
  });

  it("paused: reads the toggle and nothing else", async () => {
    const query = vi.fn(async () => ({ rows: [{ value: false }] }));
    const connect = vi.fn();
    const r = await runRollPastDraftsOnce({ query, connect } as never, { timeZone: TZ, now: NOW, log: () => {} });
    expect(r.skipped).toBe("paused");
    expect(query).toHaveBeenCalledTimes(1);
    expect(connect).not.toHaveBeenCalled();
  });

  it("no zone: not scheduled", async () => {
    const boss = { createQueue: vi.fn(), work: vi.fn(), schedule: vi.fn() };
    const lines: string[] = [];
    expect(await registerRollPastDraftsJob(boss, { query: vi.fn(), connect: vi.fn() } as never, undefined, (l) => lines.push(l))).toBe(false);
    expect(boss.schedule).not.toHaveBeenCalled();
    expect(lines).toEqual([ROLL_NO_TZ_LINE]);
    expect(await registerRollPastDraftsJob(boss, { query: vi.fn(), connect: vi.fn() } as never, TZ, () => {})).toBe(true);
    expect(boss.schedule).toHaveBeenCalledWith("roll-past-drafts", "7 * * * *", {}, { tz: TZ });
  });
});
