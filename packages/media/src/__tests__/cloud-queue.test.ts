import { describe, expect, it } from "vitest";
import { asQueue, editorRun, queueTimes, sessionLive, startingAt, usualS, type CloudQueue } from "../cloud-queue.js";

const at = (hm: string) => new Date(`2026-06-10T${hm}:00Z`);
const q = (over: Partial<CloudQueue> = {}): CloudQueue => ({ asks: [], work: [], took: [], seenAt: null, leftAt: null, by: null, starts: [], ...over });
const min = (d: Date, from: Date) => Math.round((d.getTime() - from.getTime()) / 60_000);

describe("Claude's list: when", () => {
  it("the next and the last run, in his own time, also over night and in a half-hour zone", () => {
    const iso = (d: Date) => d.toISOString().slice(0, 16);
    expect(iso(editorRun(at("09:10"), "UTC"))).toBe("2026-06-10T09:48");
    expect(iso(editorRun(at("09:48"), "UTC"))).toBe("2026-06-10T10:48");
    expect(iso(editorRun(at("09:50"), "UTC", true))).toBe("2026-06-10T09:48");
    expect(iso(editorRun(at("23:10"), "UTC"))).toBe("2026-06-11T08:48");
    expect(iso(editorRun(at("03:10"), "UTC", true))).toBe("2026-06-09T21:48");
    expect(iso(editorRun(at("03:00"), "Asia/Kolkata"))).toBe("2026-06-10T03:18"); // 8:48 there
  });
  it("nobody at work: they start with the next run, one after the other", () => {
    const now = at("09:10");
    const t = queueTimes([{ id: "a", style: "gym-edit" }, { id: "b", style: null }], q(), now, at("09:48"));
    expect(t.map((x) => [min(x.startsAt, now), min(x.readyAt, now), x.share, x.stage])).toEqual([[40, 46, 0, null], [46, 54, 0, null]]);
  });
  it("at work: the bar follows the stage and the clock, the rest waits its turn", () => {
    const now = at("09:52");
    const work = (stage: "looking" | "cutting" | "checking", from: string) => [{ id: "b", name: null, stage, startedAt: at(from).toISOString(), stageAt: at("09:51").toISOString() }];
    const jobs = [{ id: "a", style: "gym-edit" }, { id: "b", style: "gym-edit" }];
    const run = (w: ReturnType<typeof work>) => queueTimes(jobs, q({ work: w, seenAt: at("09:51").toISOString() }), now, at("10:48"));
    const [a, b] = run(work("cutting", "09:49"));
    expect(b).toMatchObject({ stage: "cutting", share: 0.5, slow: false });
    expect(min(b!.readyAt, now)).toBe(3);
    expect([min(a!.startsAt, now), min(a!.readyAt, now)]).toEqual([3, 9]);
    expect(run(work("looking", "09:49"))[1]!.share).toBe(0.45); // time alone doesn't say it's being cut
    expect(run(work("checking", "09:51"))[1]!.share).toBe(0.65);
    expect(run(work("checking", "09:30"))[1]).toMatchObject({ share: 0.92, slow: true });
  });
  it("a session that left, or went silent, isn't at work", () => {
    const now = at("10:00");
    expect(sessionLive(q({ seenAt: at("09:50").toISOString() }), now)).toBe(true);
    expect(sessionLive(q({ seenAt: at("09:50").toISOString(), leftAt: at("09:50").toISOString() }), now)).toBe(false);
    expect(sessionLive(q({ seenAt: at("09:30").toISOString() }), now)).toBe(false);
  });
  it("learns how long a kind takes from the last ones", () => {
    expect(usualS("gym-edit", [])).toBe(360);
    const took = [200, 260, 240].map((s) => ({ style: "gym-edit", s }));
    expect(usualS("gym-edit", took)).toBe(240);
    expect(usualS("talking", took)).toBe(720);
  });
  it("a session the app just started: when it should be there, until it checks in or stays away", () => {
    const starts = [at("09:55").toISOString()];
    expect(startingAt(q({ starts }), at("09:56"))).toEqual(new Date("2026-06-10T09:57:30Z"));
    expect(startingAt(q({ starts }), at("10:01"))).toEqual(new Date("2026-06-10T10:01:30Z")); // slow to come
    expect(startingAt(q({ starts, seenAt: at("09:58").toISOString() }), at("09:59"))).toBeNull();
    expect(startingAt(q({ starts, seenAt: at("09:50").toISOString() }), at("10:08"))).toBeNull();
    expect(startingAt(q(), at("10:00"))).toBeNull();
  });
  it("reads whatever is stored without falling over", () => {
    expect(asQueue(null)).toEqual(q());
    expect(asQueue({ asks: [null, { id: "x", style: "beats", clipIds: ["no"], editIds: null }], work: [{ id: "a", stage: "?" }], took: [{ style: "gym-edit", s: -1 }] }).asks).toEqual([
      { id: "x", at: "", style: null, words: "", clipIds: [], part: null, remake: null, first: false, editIds: [], cant: null, gone: false },
    ]);
  });
});
