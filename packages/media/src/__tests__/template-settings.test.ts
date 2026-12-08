import { describe, expect, it } from "vitest";
import {
  autoEditDailyOrDefault,
  DEFAULT_AUTO_EDIT_DAILY,
  DEFAULT_TEMPLATE_OPTIONS,
  EDIT_TEMPLATES,
  gymSplitOrEmpty,
  isGymTemplate,
  parseGymSplit,
  parseTemplateOptions,
  TEMPLATE_LABELS,
  templateKey,
  templateOptionsOrDefault,
} from "../template-settings.js";
import type { PoolClip } from "../sessions.js";
import { groupSessions } from "../sessions.js";
import { templatePickRequests, type PoolFacts } from "../templates-pick.js";
import { exerciseById } from "@autopilot/core";

describe("template ids and options (F33)", () => {
  it("four templates with plain names; options default per template (grade on for gym edit only)", () => {
    expect(EDIT_TEMPLATES).toEqual(["montage", "gym-edit", "day-breakdown", "split-breakdown", "talking"]);
    expect(TEMPLATE_LABELS).toMatchObject({ "split-breakdown": "Split breakdown", "day-breakdown": "Day breakdown", "gym-edit": "Gym edit", montage: "Beat montage (old)", talking: "Talking (whole take)" });
    expect(isGymTemplate("montage")).toBe(false);
    expect(isGymTemplate("talking")).toBe(false);
    expect(isGymTemplate("gym-edit")).toBe(true);
    expect(templateKey("day-breakdown")).toBe("template.day-breakdown");
    expect(DEFAULT_TEMPLATE_OPTIONS["gym-edit"]).toMatchObject({ grade: true, lowerThird: false, tiktokDraft: true, music: { mode: "library", soundId: null, volume: 0.8 } });
    expect(DEFAULT_TEMPLATE_OPTIONS["day-breakdown"]).toMatchObject({ grade: false, outro: true, setsReps: true, subtitle: false });
    expect(DEFAULT_TEMPLATE_OPTIONS["split-breakdown"]).toMatchObject({ grade: false, tally: true });
  });

  it("parses partial options onto the template's defaults; refuses bad music; malformed stored values fall back", () => {
    expect(parseTemplateOptions("gym-edit", { lowerThird: true })).toEqual({ ok: true, options: { ...DEFAULT_TEMPLATE_OPTIONS["gym-edit"], lowerThird: true } });
    expect(parseTemplateOptions("day-breakdown", JSON.stringify({ music: { mode: "in-app" } }))).toMatchObject({ ok: true, options: { music: { mode: "in-app" }, outro: true } });
    expect(parseTemplateOptions("split-breakdown", { music: { mode: "library", soundId: "nope", volume: 1 } })).toEqual({ ok: false, error: "Pick a sound from Sounds, Add sound in TikTok instead, or no music." });
    expect(parseTemplateOptions("split-breakdown", { music: { mode: "library", soundId: null, volume: 3 } })).toEqual({ ok: false, error: "Volumes go from 0 to 1.5." });
    expect(parseTemplateOptions("montage" as never, {})).toMatchObject({ ok: false });
    expect(templateOptionsOrDefault("gym-edit", "{bad")).toEqual(DEFAULT_TEMPLATE_OPTIONS["gym-edit"]);
    expect(templateOptionsOrDefault("gym-edit", null)).toEqual(DEFAULT_TEMPLATE_OPTIONS["gym-edit"]);
  });

  it("daily top-up defaults: day breakdown + gym edit + talking daily, split weekly, no montage", () => {
    expect(DEFAULT_AUTO_EDIT_DAILY).toEqual({ dayBreakdown: true, gymEdit: true, splitWeekly: true, talking: true, montage: false });
    expect(autoEditDailyOrDefault(null)).toEqual(DEFAULT_AUTO_EDIT_DAILY);
    expect(autoEditDailyOrDefault({ gymEdit: false })).toEqual({ ...DEFAULT_AUTO_EDIT_DAILY, gymEdit: false });
    expect(autoEditDailyOrDefault({ gymEdit: "yes" })).toEqual(DEFAULT_AUTO_EDIT_DAILY);
  });
});

describe("the creator's split, settings gym_split (F33)", () => {
  it("days with a name and 1–6 muscle groups, in order; names trimmed, muscles de-duplicated", () => {
    const r = parseGymSplit({ split: [{ name: "  Push ", muscles: ["Chest", "Shoulders", "Triceps", "Chest"] }, { name: "Back & Biceps", muscles: ["Back", "Biceps"] }, { name: "Legs/Glutes", muscles: ["Quads", "Glutes"] }] });
    expect(r).toEqual({
      ok: true,
      split: {
        split: [
          { name: "Push", muscles: ["Chest", "Shoulders", "Triceps"] },
          { name: "Back & Biceps", muscles: ["Back", "Biceps"] },
          { name: "Legs/Glutes", muscles: ["Quads", "Glutes"] },
        ],
      },
    });
    expect(parseGymSplit({ split: [] })).toEqual({ ok: true, split: { split: [] } });
  });

  it("2026-12-07: a day may carry its weekday and the creator's exercise names (trimmed, de-duplicated); null/empty ones are left out", () => {
    const r = parseGymSplit({
      split: [
        { name: "Push", muscles: ["Chest"], weekday: "mon", exercises: [" Flat  Bench Press ", "Face Pulls", "face pulls"] },
        { name: "Pull", muscles: ["Back"], weekday: null, exercises: [] },
      ],
    });
    expect(r).toEqual({ ok: true, split: { split: [{ name: "Push", muscles: ["Chest"], weekday: "mon", exercises: ["Flat Bench Press", "Face Pulls"] }, { name: "Pull", muscles: ["Back"] }] } });
    expect(parseGymSplit({ split: [{ name: "Push", muscles: ["Chest"], weekday: "monday" }] })).toEqual({ ok: false, error: "Day 1: pick a weekday from the list." });
    const bad = (exercises: string[]) => parseGymSplit({ split: [{ name: "Push", muscles: ["Chest"], exercises }] });
    expect(bad(["Bench Press 3x5"])).toMatchObject({ ok: true });
    expect(bad(["Bench: heavy"])).toMatchObject({ ok: false, error: expect.stringMatching(/^Day 1: list up to 20 exercises/) });
    expect(bad(["x".repeat(41)])).toMatchObject({ ok: false });
    expect(bad(["Squats at the park"])).toMatchObject({ ok: false, error: expect.stringMatching(/no places/) });
    expect(bad(Array.from({ length: 21 }, (_, i) => `Move ${i}`))).toMatchObject({ ok: false });
  });

  it("refuses in plain words: too many days, empty or long names, places, unknown muscles", () => {
    const day = { name: "Push", muscles: ["Chest"] };
    expect(parseGymSplit({ split: Array(8).fill(day) })).toEqual({ ok: false, error: "Keep the split to 7 days or fewer." });
    expect(parseGymSplit({ split: [day, { name: " ", muscles: ["Back"] }] })).toMatchObject({ ok: false, error: expect.stringMatching(/^Day 2: give it a short name/) });
    expect(parseGymSplit({ split: [{ name: "x".repeat(25), muscles: ["Back"] }] })).toMatchObject({ ok: false, error: expect.stringMatching(/^Day 1:/) });
    expect(parseGymSplit({ split: [{ name: "Campus Rec Center", muscles: ["Back"] }] })).toMatchObject({ ok: false, error: expect.stringMatching(/no places/) });
    expect(parseGymSplit({ split: [{ name: "Push!", muscles: ["Back"] }] })).toMatchObject({ ok: false });
    expect(parseGymSplit({ split: [{ name: "Arms", muscles: ["Lats"] }] })).toEqual({ ok: false, error: "Day 1: pick 1 to 6 muscle groups from the list." });
    expect(parseGymSplit({ split: [{ name: "Arms", muscles: [] }] })).toEqual({ ok: false, error: "Day 1: pick 1 to 6 muscle groups from the list." });
    expect(parseGymSplit("{nope")).toEqual({ ok: false, error: "The split couldn't be read." });
    expect(gymSplitOrEmpty({ split: "x" })).toEqual({ split: [] });
  });
});

describe("template-aware auto-pick (F33, pure)", () => {
  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const NOW = new Date("2026-12-03T12:00:00Z");
  const clip = (n: number, at: string, o: Partial<PoolClip> = {}): PoolClip => ({ mediaId: id(n), videoType: "workout", recordedAt: at, name: `IMG_${n}.MOV`, folder: null, durationS: 20, posterKey: null, ...o });
  const facts = (entries: Array<[number, string | null, Partial<PoolFacts>?]>) =>
    new Map(entries.map(([n, ex, o]) => [id(n), { mediaId: id(n), exercise: ex ? exerciseById(ex) : null, posing: false, reps: 8, bestSetS: 12, effort: 4, measured: true, cuts: null, ...o }] as const));
  /** A session of clips 1 minute apart. */
  const day = (base: number, date: string, exs: string[]) => exs.map((_, k) => clip(base + k, `${date}T15:${String(k).padStart(2, "0")}:00Z`));

  it("day breakdown: the latest session with 5+ distinct exercises; its labels with S × R; poses ride along", () => {
    const older = day(10, "2026-12-01", ["bench-press", "overhead-press", "lateral-raise", "triceps-pushdown", "cable-fly"]);
    const newer = day(20, "2026-12-02", ["squat", "squat", "leg-press", "leg-curl", "calf-raise"]);
    const pose = clip(30, "2026-12-01T15:30:00Z", { videoType: "physique" });
    const f = facts([
      [10, "bench-press"], [11, "overhead-press"], [12, "lateral-raise"], [13, "triceps-pushdown"], [14, "cable-fly"],
      [20, "squat"], [21, "squat", { reps: 6 }], [22, "leg-press"], [23, "leg-curl"], [24, "calf-raise"],
      [30, null, { posing: true }],
    ]); // prettier-ignore
    const sessions = groupSessions([...older, ...newer, pose], { timeZone: "UTC" });
    const r = templatePickRequests("day-breakdown", sessions, f, { limit: 5, now: NOW });
    expect(r.reason).toBeNull();
    expect(r.requests).toHaveLength(1); // the newer session has only 4 distinct exercises
    expect(r.requests[0]).toMatchObject({ template: "day-breakdown", day: "2026-12-01", title: "Push Day" });
    expect(r.requests[0]!.sourceIds).toEqual([...older.map((c) => c.mediaId), id(30)]);
    expect(r.requests[0]!.exercises!.map((x) => x.label)).toEqual(["Bench Press\n1 × 8", "Overhead Press\n1 × 8", "Lateral Raise\n1 × 8", "Triceps Pushdown\n1 × 8", "Cable Fly\n1 × 8"]);
    const none = templatePickRequests("day-breakdown", groupSessions(newer, { timeZone: "UTC" }), f, { limit: 1, now: NOW });
    expect(none).toEqual({ requests: [], reason: expect.stringMatching(/No session has 5 different exercises yet \(the most in one session: 4\)/) });
  });

  it("split breakdown: sessions of the last 10 days with 2+ exercises, 3–6 of them, oldest first, within 40 sources", () => {
    const sessions = [
      day(100, "2026-11-20", ["squat", "leg-press"]), // 13 days old: out
      day(200, "2026-11-26", ["bench-press", "overhead-press", "triceps-pushdown"]),
      day(300, "2026-11-28", ["lat-pulldown", "barbell-row"]),
      day(400, "2026-11-30", ["squat"]), // one exercise: out
      day(500, "2026-12-02", ["squat", "romanian-deadlift", "calf-raise"]),
    ];
    const ex: Array<[number, string]> = [
      [100, "squat"], [101, "leg-press"], [200, "bench-press"], [201, "overhead-press"], [202, "triceps-pushdown"],
      [300, "lat-pulldown"], [301, "barbell-row"], [400, "squat"], [500, "squat"], [501, "romanian-deadlift"], [502, "calf-raise"],
    ]; // prettier-ignore
    const r = templatePickRequests("split-breakdown", groupSessions(sessions.flat(), { timeZone: "UTC" }), facts(ex), { limit: 1, now: NOW });
    expect(r.requests).toHaveLength(1);
    const q = r.requests[0]!;
    expect(q.title).toBe("My 3-Day Workout Split");
    expect(q.days!.map((d) => [d.day, d.name])).toEqual([
      ["2026-11-26", "Push"],
      ["2026-11-28", "Pull"],
      ["2026-12-02", "Leg"],
    ]);
    expect(q.sourceIds).toEqual([200, 201, 202, 300, 301, 500, 501, 502].map(id));
    const two = templatePickRequests("split-breakdown", groupSessions([...sessions[1]!, ...sessions[2]!], { timeZone: "UTC" }), facts(ex), { limit: 1, now: NOW });
    expect(two).toEqual({ requests: [], reason: expect.stringMatching(/needs 3 training days.*there are 2/) });
  });

  it("gym edit: measured clips with a clean 4+ rep set first (best first), never physique or excluded clips; else long unmeasured clips", () => {
    const s = day(600, "2026-12-02", ["a", "b", "c", "d", "e"]);
    s.push(clip(605, "2026-12-02T15:30:00Z", { videoType: "physique" }));
    const f = facts([
      [600, "squat", { reps: 5, effort: 3 }],
      [601, "bench-press", { reps: 9, effort: 5 }],
      [602, "leg-press", { reps: 3 }],
      [603, null, { measured: false, bestSetS: null, reps: null }],
      [604, "lat-pulldown", { reps: 8, effort: 4 }],
      [605, null, { reps: 10, effort: 9 }],
    ]);
    const sessions = groupSessions(s, { timeZone: "UTC" });
    // The best (601) with the runner-up of its session (600) as a fallback for the job; likelyUsed = the best only.
    const r = templatePickRequests("gym-edit", sessions, f, { limit: 2, now: NOW, exclude: new Set([id(604)]) });
    expect(r.requests.map((q) => [q.sourceIds, q.likelyUsed])).toEqual([
      [[id(600), id(601)], [id(601)]],
      [[id(603)], []],
    ]);
    const one = templatePickRequests("gym-edit", sessions, f, { limit: 1, now: NOW });
    expect(one.requests.map((q) => q.sourceIds)).toEqual([[id(600), id(601), id(604)]]);
    expect(templatePickRequests("gym-edit", sessions, f, { limit: 1, now: NOW, exclude: new Set(s.map((c) => c.mediaId)) }).reason).toMatch(/No gym clips/);
  });

  it("gym edit: a measured clip whose best set is under ~8 s isn't queued (the planner refuses it; 2026-12-08 a 6 s edit got made)", () => {
    const s = day(700, "2026-12-02", ["a", "b", "c"]);
    const f = facts([
      [700, "back-extension", { reps: 4, bestSetS: 6 }],
      [701, "back-extension", { reps: 5, bestSetS: 7.2 }],
      [702, "squat", { reps: 6, bestSetS: 7.6 }],
    ]);
    const sessions = groupSessions(s, { timeZone: "UTC" });
    expect(templatePickRequests("gym-edit", sessions, f, { limit: 3, now: NOW }).requests.map((q) => q.likelyUsed)).toEqual([[id(702)]]);
    const short = templatePickRequests("gym-edit", groupSessions(s.slice(0, 2), { timeZone: "UTC" }), f, { limit: 3, now: NOW });
    expect(short).toEqual({ requests: [], reason: expect.stringMatching(/about 8 seconds or longer/) });
  });

  it("day breakdown: a finished full log (one finished video over 30 s with cuts) is picked on its own when it's the newest footage", () => {
    const older = day(700, "2026-12-01", ["bench-press", "overhead-press", "lateral-raise", "triceps-pushdown", "cable-fly"]);
    const log = clip(800, "2026-12-02T18:00:00Z", { role: "final", durationS: 95, name: "leg day log.mp4" });
    const raw = clip(801, "2026-12-02T19:00:00Z", { role: "raw", durationS: 45 }); // a long raw set is not a log
    const f = facts([[700, "bench-press"], [701, "overhead-press"], [702, "lateral-raise"], [703, "triceps-pushdown"], [704, "cable-fly"], [800, null, { cuts: 4 }], [801, "squat"]]);
    const sessions = groupSessions([...older, log, raw], { timeZone: "UTC" });
    const r = templatePickRequests("day-breakdown", sessions, f, { limit: 1, now: NOW });
    expect(r.requests).toEqual([expect.objectContaining({ sourceIds: [id(800)], title: "Leg Day", day: "2026-12-02" })]);
    // A log already measured without internal cuts is not one; then the newest qualifying session wins.
    const f2 = facts([[700, "bench-press"], [701, "overhead-press"], [702, "lateral-raise"], [703, "triceps-pushdown"], [704, "cable-fly"], [800, null, { cuts: 0 }], [801, "squat"]]);
    expect(templatePickRequests("day-breakdown", sessions, f2, { limit: 1, now: NOW }).requests[0]).toMatchObject({ day: "2026-12-01", title: "Push Day" });
  });

  it("gym edit: the newest session's best set first (recency), then older sessions", () => {
    const old = day(900, "2026-11-28", ["a"]);
    const recent = day(910, "2026-12-02", ["a"]);
    const f = facts([[900, "squat", { reps: 10, effort: 9 }], [910, "squat", { reps: 5, effort: 2 }]]);
    const r = templatePickRequests("gym-edit", groupSessions([...old, ...recent], { timeZone: "UTC" }), f, { limit: 2, now: NOW });
    expect(r.requests.map((q) => q.sourceIds[0])).toEqual([id(910), id(900)]);
  });
});

