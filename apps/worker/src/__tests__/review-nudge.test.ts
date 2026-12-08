import { describe, expect, it } from "vitest";
import { REVIEW_IDLE_HOURS, REVIEW_NUDGE_CRON, REVIEW_NUDGE_NO_TZ_LINE, registerReviewNudgeJob, reviewNudgeMessage, runReviewNudgeOnce } from "../jobs/review-nudge.js";
import { QUEUES } from "../queue.js";

/**
 * 2026-12-08: edits sat in Review with no nudge (the 'ready-for-approval' push lost its writer in S1.5) and almost
 * nothing posted. The morning nudge says what's waiting, or what feeds the pipeline when nothing was made.
 */
describe("reviewNudgeMessage", () => {
  it("edits waiting: how many, how old, and that nothing posts until approved", () => {
    expect(reviewNudgeMessage({ waiting: 1, oldestDays: 0, madeRecently: 3 })).toBe("1 edit is waiting in Review. Nothing posts until you tap Approve & schedule; Discard the ones you don't want.");
    expect(reviewNudgeMessage({ waiting: 3, oldestDays: 1, madeRecently: 0 })).toMatch(/^3 edits are waiting in Review \(the oldest since yesterday\)\./);
    expect(reviewNudgeMessage({ waiting: 5, oldestDays: 4, madeRecently: 0 })).toMatch(/^5 edits are waiting in Review \(the oldest for 4 days\)\./);
  });

  it("none waiting and none made for 2 days: what feeds the pipeline; none waiting but edits being made: nothing to say", () => {
    expect(reviewNudgeMessage({ waiting: 0, oldestDays: 0, madeRecently: 0 })).toMatch(/No new edits in 2 days.*Library → Upload.*Review → Make edits/);
    expect(reviewNudgeMessage({ waiting: 0, oldestDays: 0, madeRecently: 2 })).toBeNull();
  });

  it("counts only: no titles, captions, clip names or places can reach the line", () => {
    for (const s of [{ waiting: 2, oldestDays: 3, madeRecently: 1 }, { waiting: 0, oldestDays: 0, madeRecently: 0 }]) expect(reviewNudgeMessage(s)!).toMatch(/^[\w\s().,;'&→]+$/);
  });
});

function stub(state: { waiting: number; oldest_days: number; made_recently: number }, alreadyToday = false) {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const db = {
    async query(sql: string, params?: unknown[]) {
      calls.push({ sql, params });
      if (/as made_recently/.test(sql)) return { rows: [state] };
      if (/insert into alerts/.test(sql)) return { rows: alreadyToday ? [] : [{ id: "x" }] };
      throw new Error(`unexpected SQL: ${sql}`);
    },
  };
  return { db, calls };
}

describe("runReviewNudgeOnce", () => {
  const now = new Date("2026-12-09T17:41:00Z");
  it("raises one 'review-waiting' alert (platform all, no item) at most once per 20 h", async () => {
    const { db, calls } = stub({ waiting: 2, oldest_days: 1, made_recently: 0 });
    const lines: string[] = [];
    const r = await runReviewNudgeOnce(db, { now, log: (l) => lines.push(l) });
    expect(r).toMatchObject({ state: { waiting: 2, oldestDays: 1, madeRecently: 0 }, alertRaised: true });
    expect(calls[0]!.params).toEqual([REVIEW_IDLE_HOURS]);
    const ins = calls.find((c) => /insert into alerts/.test(c.sql))!;
    expect(ins.sql).toMatch(/select 'review-waiting', null, 'all', \$1, \$2/);
    expect(ins.sql).toMatch(/not exists \(select 1 from alerts where kind = 'review-waiting' and created_at > \$2::timestamptz - interval '20 hours'\)/);
    expect(ins.params).toEqual([r.message, now.toISOString()]);
    expect(lines).toEqual(["[review-nudge] waiting=2 oldest=1d made48h=0 alert=raised"]);
  });

  it("already nudged today: no second row; nothing to say: no insert at all", async () => {
    const a = stub({ waiting: 2, oldest_days: 0, made_recently: 1 }, true);
    expect((await runReviewNudgeOnce(a.db, { now, log: () => {} })).alertRaised).toBe(false);
    const b = stub({ waiting: 0, oldest_days: 0, made_recently: 4 });
    const r = await runReviewNudgeOnce(b.db, { now, log: () => {} });
    expect(r).toMatchObject({ message: null, alertRaised: false });
    expect(b.calls.some((c) => /insert into alerts/.test(c.sql))).toBe(false);
  });

  it("is scheduled mid-morning creator-local, not with the 03:30 top-up; no zone → not scheduled", async () => {
    expect(REVIEW_NUDGE_CRON).toBe("41 9 * * *");
    const scheduled: unknown[][] = [];
    const boss = { createQueue: async () => {}, work: async () => {}, schedule: async (...a: unknown[]) => void scheduled.push(a) };
    const lines: string[] = [];
    expect(await registerReviewNudgeJob(boss, stub({ waiting: 0, oldest_days: 0, made_recently: 0 }).db, undefined, (l) => lines.push(l))).toBe(false);
    expect(lines).toEqual([REVIEW_NUDGE_NO_TZ_LINE]);
    expect(await registerReviewNudgeJob(boss, stub({ waiting: 0, oldest_days: 0, made_recently: 0 }).db, "Etc/UTC")).toBe(true);
    expect(scheduled).toEqual([[QUEUES.reviewNudge, "41 9 * * *", {}, { tz: "Etc/UTC" }]]);
  });
});
