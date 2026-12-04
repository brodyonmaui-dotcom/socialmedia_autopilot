import { describe, expect, it } from "vitest";
import { AUTO_EDIT_SOURCE_SQL, autoPickRequests, groupSessions, isAutoEditSource, localDay, type PoolClip } from "../sessions.js";

const c = (n: number, at: string, o: Partial<PoolClip> = {}): PoolClip => ({
  mediaId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  videoType: "workout",
  recordedAt: at,
  name: `IMG_${n}.MOV`,
  folder: null,
  durationS: 30,
  posterKey: null,
  ...o,
});

describe("groupSessions", () => {
  it("same capture day groups; a gap over 3 h starts a new session; newest session first", () => {
    const s = groupSessions([
      c(1, "2026-11-20T08:00:00Z"),
      c(2, "2026-11-20T08:20:00Z"),
      c(3, "2026-11-20T12:00:00Z"), // 3 h 40 later → new session
      c(4, "2026-11-21T09:00:00Z"),
    ]);
    expect(s.map((x) => [x.key, x.clips.map((y) => y.name)])).toEqual([
      ["day:2026-11-21:1", ["IMG_4.MOV"]],
      ["day:2026-11-20:2", ["IMG_3.MOV"]],
      ["day:2026-11-20:1", ["IMG_1.MOV", "IMG_2.MOV"]],
    ]);
  });

  it("a gap of exactly 3 h stays in the session; a new local day splits even without a gap", () => {
    const s = groupSessions([c(1, "2026-11-20T20:00:00Z"), c(2, "2026-11-20T23:00:00Z"), c(3, "2026-11-21T00:30:00Z")], { timeZone: "UTC" });
    expect(s.map((x) => x.clips.length)).toEqual([1, 2]);
  });

  it("the creator's time zone decides the day", () => {
    expect(localDay("2026-11-21T02:00:00Z", "America/Los_Angeles")).toBe("2026-11-20");
    expect(localDay("2026-11-21T02:00:00Z")).toBe("2026-11-21");
    const s = groupSessions([c(1, "2026-11-20T23:00:00Z"), c(2, "2026-11-21T01:00:00Z")], { timeZone: "America/Los_Angeles" });
    expect(s).toHaveLength(1);
  });

  it("folder wins: clips with a folder form its session whatever the day", () => {
    const s = groupSessions([c(1, "2026-11-01T08:00:00Z", { folder: "Push A" }), c(2, "2026-11-01T08:10:00Z"), c(3, "2026-11-09T08:00:00Z", { folder: "Push A" })]);
    const f = s.find((x) => x.folder === "Push A")!;
    expect(f.key).toBe("folder:Push A");
    expect(f.clips.map((x) => x.name)).toEqual(["IMG_1.MOV", "IMG_3.MOV"]);
    expect(s).toHaveLength(2);
  });

  it("recording order inside a session: time, then natural file name", () => {
    const s = groupSessions([c(10, "2026-11-20T08:00:00Z"), c(9, "2026-11-20T08:00:00Z"), c(1, "2026-11-20T08:05:00Z")]);
    expect(s[0]!.clips.map((x) => x.name)).toEqual(["IMG_9.MOV", "IMG_10.MOV", "IMG_1.MOV"]);
  });
});

describe("autoPickRequests", () => {
  it("one workout edit per session with ≥ 4 clips (first maxClips), one physique edit per physique clip, up to the limit", () => {
    const sessions = groupSessions([
      ...[1, 2, 3, 4, 5].map((n) => c(n, `2026-11-20T08:0${n}:00Z`)),
      c(6, "2026-11-20T08:30:00Z", { videoType: "physique" }),
      c(7, "2026-11-20T08:31:00Z", { videoType: null }), // older untyped gym clip = workout
      ...[11, 12, 13].map((n) => c(n, `2026-11-22T08:${n}:00Z`)), // only 3: no workout edit
      c(14, "2026-11-22T09:00:00Z", { videoType: "physique" }),
    ]);
    const r = autoPickRequests(sessions, { workoutMaxClips: 4, limit: 10 });
    expect(r.map((x) => [x.videoType, x.sourceIds.map((id) => Number(id.slice(-2)))])).toEqual([
      ["physique", [14]],
      ["workout", [1, 2, 3, 4]],
      ["physique", [6]],
    ]);
    expect(autoPickRequests(sessions, { workoutMaxClips: 8, limit: 2 })).toHaveLength(2);
    expect(autoPickRequests(sessions, { workoutMaxClips: 8, limit: 0 })).toEqual([]);
  });
});

describe("isAutoEditSource (which clips are footage)", () => {
  it("unsorted raw takes, or unsorted finished clips typed Workout/Physique; never filed/scheduled/posted/used/archived or pillar-only", () => {
    expect(isAutoEditSource({ role: "raw", lifecycle: "new", videoType: null })).toBe(true);
    expect(isAutoEditSource({ role: "final", lifecycle: "new", videoType: "workout" })).toBe(true);
    expect(isAutoEditSource({ role: "final", lifecycle: "new", videoType: "physique" })).toBe(true);
    expect(isAutoEditSource({ role: "final", lifecycle: "new", videoType: null })).toBe(false); // 0019's old library: pillar only
    expect(isAutoEditSource({ role: "final", lifecycle: "new", videoType: "yap" })).toBe(false);
    for (const l of ["ready", "review", "scheduled", "posted", "used", "archived"]) {
      expect(isAutoEditSource({ role: "final", lifecycle: l, videoType: "workout" })).toBe(false);
      expect(isAutoEditSource({ role: "raw", lifecycle: l, videoType: "workout" })).toBe(false);
    }
    expect(AUTO_EDIT_SOURCE_SQL("x")).toBe("(x.lifecycle = 'new' and (x.role = 'raw' or (x.role = 'final' and x.video_type in ('workout','physique'))) and x.example_for is null)");
    // F33: a style example (another creator's video) is never footage, whatever else it is.
    expect(isAutoEditSource({ role: "raw", lifecycle: "new", videoType: "workout", exampleFor: "gym-edit" })).toBe(false);
    // F33 talking: unsorted yap/trading takes, raw or finished; a split breakdown may also recap used clips.
    expect(isAutoEditSource({ role: "final", lifecycle: "new", videoType: "yap" }, "talking")).toBe(true);
    expect(isAutoEditSource({ role: "raw", lifecycle: "new", videoType: "trading" }, "talking")).toBe(true);
    expect(isAutoEditSource({ role: "raw", lifecycle: "new", videoType: "workout" }, "talking")).toBe(false);
    expect(isAutoEditSource({ role: "final", lifecycle: "used", videoType: "workout" }, "split-breakdown")).toBe(true);
    expect(isAutoEditSource({ role: "final", lifecycle: "used", videoType: "workout" }, "day-breakdown")).toBe(false);
  });
});
