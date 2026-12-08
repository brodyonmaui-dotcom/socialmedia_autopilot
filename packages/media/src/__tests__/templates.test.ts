import { describe, expect, it } from "vitest";
import { edlCutTimes } from "../autoedit.js";
import { outputDuration, parseEdl, type Edl } from "../edl.js";
import { DEFAULT_TEMPLATE_OPTIONS, type TemplateOptions } from "../template-settings.js";
import { exerciseById } from "@autopilot/core";
import { captionTemplateFor, dayNameFor, labelNamer, planDayBreakdown, planGymEdit, planSplitBreakdown, sessionHints, TEMPLATE_TEXT, weekdayOf, type TemplateClip } from "../templates.js";
import { fixtureClip, session, setClip, uuid, type FixtureClip } from "./template-fixtures.js";

/**
 * F33 template planners: golden EDLs from synthetic understanding data (template-fixtures.ts: 10 fps motion with
 * sets of reps, walking and rest; vision frames with exercise ids and poses). The goldens pin the shots, every text
 * (timing, height, look) and the sound; the property checks pin the spec's rules (never walking/setup in a working
 * shot, labels on the cut, the tally, the drop).
 */
const SOUND = uuid(9999);
const opts = (t: keyof typeof DEFAULT_TEMPLATE_OPTIONS, o: Partial<TemplateOptions> = {}): TemplateOptions => ({ ...DEFAULT_TEMPLATE_OPTIONS[t], ...o });
const n = (id: string) => Number(id.slice(-4));
const shots = (e: Edl) => e.clips.map((c) => [n(c.mediaId), c.inS, c.outS]);
const texts = (e: Edl) => e.texts.map((t) => [t.startS, t.endS, t.y, t.text]);
const clips = (xs: FixtureClip[]) => xs.map((x) => x.clip);
const overlap = (a: number, b: number, s: [number, number]) => Math.max(0, Math.min(b, s[1]) - Math.max(a, s[0]));

/** No working shot may touch walking, and none may come within 0.6 s of a frame labelled walking/setup. */
function expectNoWalking(e: Edl, all: FixtureClip[], skip = 0) {
  const byId = new Map(all.map((x) => [x.clip.mediaId, x]));
  for (const c of e.clips.slice(skip)) {
    const x = byId.get(c.mediaId)!;
    for (const w of x.walk) expect(overlap(c.inS, c.outS, w), `${n(c.mediaId)} ${c.inS}–${c.outS} walks`).toBe(0);
    for (const f of x.clip.vision ?? []) if (f.activity === "walking" || f.activity === "setup") expect(f.t < c.inS - 0.6 || f.t > c.outS + 0.6, `${n(c.mediaId)} frame ${f.t}`).toBe(true);
    expect(x.reps.some((r) => c.inS >= r[0] - 1e-6 && c.outS <= r[1] + 1e-6) || x.pose.some((p) => c.inS >= p[0] && c.outS <= p[1]), `${n(c.mediaId)} ${c.inS}–${c.outS} outside the reps`).toBe(true);
  }
}

describe("gym edit (F33)", () => {
  const squat = setClip(50, "squat", "2026-11-30T15:00:00Z", 14);
  const press = setClip(51, "leg-press", "2026-11-30T15:01:00Z", 6);

  it("golden: one continuous take of 5 clean reps (10 s), in on a rep start, out on a lockout; drop at 35 %; moody; no text", () => {
    const { edl, info } = planGymEdit({ clips: clips([squat, press]), options: opts("gym-edit"), soundId: SOUND, drop: 9, seed: 1 });
    expect(edl).toEqual({
      v: 1,
      fit: "fill",
      clips: [{ mediaId: uuid(50), inS: 5, outS: 15, speed: 1 }],
      texts: [],
      sound: { soundId: SOUND, offsetS: 5.5, volume: 0.8 },
      originalVolume: 0.1,
      coverS: 3,
      grade: "moody",
    });
    expect(info).toEqual({ template: "gym-edit", title: null, exercise: "Squat", reps: 5, durationS: 10 });
    expect(parseEdl(edl).ok).toBe(true);
    // Rep boundaries of the fixture fall every 2 s from the set's start (3 s): in and out sit on them.
    expect((edl.clips[0]!.inS - 3) % 2).toBeCloseTo(0, 6);
    expect((edl.clips[0]!.outS - 3) % 2).toBeCloseTo(0, 6);
    // The drop lands at 35 % of the clip, inside 20–50 %.
    expect((9 - edl.sound!.offsetS) / outputDuration(edl)).toBeCloseTo(0.35, 6);
    expectNoWalking(edl, [squat, press]);
  });

  it("8–12 s whatever the tempo (hard cap 20), 4–10 reps; the lower-third line only when asked; no sound = the clip's own", () => {
    // (Rhythms up to ~2.7 s are measured from motion; slower sets need the vision labels: periodicity.ts.)
    for (const [P, seed] of [
      [1.2, 2],
      [1.6, 3],
      [2, 4],
      [2.5, 5],
    ] as const) {
      const c = fixtureClip(60, [["walk", 3], ["reps", 30], ["walk", 3]], { exercise: "barbell-row", at: "2026-11-30T15:00:00Z", periodS: P, seed });
      const { edl, info } = planGymEdit({ clips: [c.clip], options: opts("gym-edit", { lowerThird: true, grade: false, music: { mode: "in-app" } }), soundId: SOUND, seed });
      const D = outputDuration(edl);
      expect(D, `P=${P}`).toBeGreaterThanOrEqual(7.5);
      expect(D, `P=${P}`).toBeLessThanOrEqual(12.5);
      expect(info.reps!).toBeGreaterThanOrEqual(4);
      expect(info.reps!).toBeLessThanOrEqual(10);
      expect(edl.sound).toBeNull(); // in-app: TikTok adds the sound; no bed
      expect(edl.originalVolume).toBe(1);
      expect("grade" in edl).toBe(false);
      expect(edl.texts).toEqual([
        { text: "BARBELL ROW", startS: 0.3, endS: D, position: "bottom", style: "bold", x: 0.5, y: TEMPLATE_TEXT.gymLine.y, size: TEMPLATE_TEXT.gymLine.size, color: "#FFFFFF", bg: "shadow", align: "center", font: "classic" },
      ]);
      expectNoWalking(edl, [c]);
    }
  });

  it("fails in plain words when no clip has a clean set of 4+ reps (walking alone, or a 2-rep set)", () => {
    const walking = fixtureClip(70, [["walk", 12]], { at: "2026-11-30T15:00:00Z" });
    const short = setClip(71, "squat", "2026-11-30T15:01:00Z", 3);
    expect(() => planGymEdit({ clips: clips([walking, short]), options: opts("gym-edit"), seed: 1 })).toThrow(/clean set of at least 4 reps/);
  });

  // 2026-12-08: the creator got a 6 s gym edit (a few quick hyperextensions + a song). Sets of about 6–9 s used to give
  // 5–7 s edits, some with 3 reps: whole reps were counted down to fit the set and nothing checked the result.
  const quick = (n: number, repsS: number, periodS: number) =>
    fixtureClip(n, [["walk", 3], ["reps", repsS], ["walk", 3]], { exercise: "back-extension", at: "2026-11-30T15:00:00Z", periodS, seed: n });

  it("never under 8 s (7.5 with slack) nor under 4 reps, at any tempo: a short set fails in plain words instead", () => {
    let made = 0;
    let refused = 0;
    for (const P of [1.2, 1.5, 1.8, 2, 2.4]) {
      for (const repsS of [6, 7, 8, 9, 10]) {
        const c = quick(90, repsS, P);
        for (let seed = 1; seed <= 6; seed++) {
          let r: ReturnType<typeof planGymEdit>;
          try {
            r = planGymEdit({ clips: [c.clip], options: opts("gym-edit"), soundId: SOUND, seed });
          } catch (err) {
            expect((err as Error).message, `P=${P} ${repsS}s`).toMatch(/about 8 seconds/);
            refused++;
            continue;
          }
          made++;
          expect(outputDuration(r.edl), `P=${P} ${repsS}s seed ${seed}`).toBeGreaterThanOrEqual(7.5);
          expect(r.info.reps!, `P=${P} ${repsS}s seed ${seed}`).toBeGreaterThanOrEqual(4);
          expectNoWalking(r.edl, [c]);
        }
      }
    }
    // Both happen across these shapes: long-enough sets still make edits, short ones are refused.
    expect(made).toBeGreaterThan(0);
    expect(refused).toBeGreaterThan(0);
  });

  it("a short set never wins over a full one, whatever the seed (the old pick could land on either)", () => {
    const short = quick(91, 7, 1.5);
    const full = quick(92, 12, 2);
    for (let seed = 1; seed <= 25; seed++) {
      const { edl } = planGymEdit({ clips: [short.clip, full.clip], options: opts("gym-edit"), soundId: SOUND, seed });
      expect(edl.clips[0]!.mediaId, `seed ${seed}`).toBe(full.clip.mediaId);
      expect(outputDuration(edl), `seed ${seed}`).toBeGreaterThanOrEqual(7.5);
    }
  });

  it("learned settings can't take it under 8 s: lengthS [5, 9] learned from short examples still gives ≥ 7.5 s or a plain refusal", () => {
    let made = 0;
    for (const [repsS, P] of [[7, 1.5], [8, 1.5], [8, 1.2], [9.5, 1.5], [10, 2]] as const) {
      const c = quick(95, repsS, P);
      for (let seed = 1; seed <= 6; seed++) {
        let r: ReturnType<typeof planGymEdit>;
        try {
          r = planGymEdit({ clips: [c.clip], options: opts("gym-edit"), params: { lengthS: [5, 9] }, soundId: SOUND, seed });
        } catch (err) {
          expect((err as Error).message).toMatch(/about 8 seconds/);
          continue;
        }
        expect(outputDuration(r.edl), `${repsS}s P=${P} seed ${seed}`).toBeGreaterThanOrEqual(7.5);
        made++;
      }
    }
    expect(made).toBeGreaterThan(0);
  });

  it("the editor's left-out clips are respected; a redo seed varies within the best sets", () => {
    const longer = setClip(52, "leg-press", "2026-11-30T15:02:00Z", 11);
    const a = planGymEdit({ clips: clips([squat, press, longer]), options: opts("gym-edit"), seed: 1, rules: { avoidSourceIds: [uuid(50)] } });
    expect(a.edl.clips[0]!.mediaId).toBe(uuid(52));
    for (const seed of [2, 3, 4, 5]) expect(parseEdl(planGymEdit({ clips: clips([squat, press]), options: opts("gym-edit"), seed }).edl).ok).toBe(true);
  });
});

describe("day breakdown (F33)", () => {
  const push = session(1, "2026-11-30T15:00:00Z", ["bench-press", "incline-dumbbell-press", "overhead-press", "lateral-raise", "triceps-pushdown"], 2, { pose: true });

  it("golden: pose hook under the title from frame 0, one 7 s set per exercise, S × R labels 0.3 s after each cut", () => {
    const { edl, info } = planDayBreakdown({ clips: clips(push), options: opts("day-breakdown"), soundId: SOUND, seed: 1 });
    expect(shots(edl)).toEqual([
      [1, 1.267, 4.767],
      [2, 7, 14],
      [4, 5, 12],
      [6, 5, 12],
      [9, 5, 12],
      [11, 5, 12],
    ]);
    expect(texts(edl)).toEqual([
      [0, 3.5, 0.47, "Push Day"],
      [3.8, 10.5, 0.8, "Bench Press\n2 × 6"],
      [10.8, 17.5, 0.8, "Incline Dumbbell Press\n2 × 6"],
      [17.8, 24.5, 0.8, "Overhead Press\n2 × 6"],
      [24.8, 31.5, 0.8, "Lateral Raise\n2 × 6"],
      [31.8, 38.5, 0.8, "Triceps Pushdown\n2 × 6"],
    ]);
    // Classic bold, white, soft shadow, no box; the title big at 47 %, the labels at 80 %.
    for (const t of edl.texts) expect(t).toMatchObject({ style: "bold", font: "classic", color: "#FFFFFF", bg: "shadow", align: "center" });
    expect(edl.texts[0]!.size).toBe(TEMPLATE_TEXT.dayTitle.size);
    expect(edl).toMatchObject({ sound: { soundId: SOUND, offsetS: 0, volume: 0.8 }, originalVolume: 0.1, coverS: 1, fit: "fill" });
    expect("grade" in edl).toBe(false);
    expect(info).toMatchObject({ template: "day-breakdown", title: "Push Day", dayName: "Push", muscles: ["Chest", "Shoulders", "Triceps"], durationS: 38.5 });
    expect(info.exercises!.map((x) => [x.name, x.sets, x.reps])).toEqual([
      ["Bench Press", 2, 6],
      ["Incline Dumbbell Press", 2, 6],
      ["Overhead Press", 2, 6],
      ["Lateral Raise", 2, 6],
      ["Triceps Pushdown", 2, 6],
    ]);
    expect(captionTemplateFor(info)).toEqual({ kind: "day-breakdown", dayName: "Push" });
  });

  it("rules of the format: title until the first cut, labels change on the cut, 6–8 s shots, 35–60 s, never walking", () => {
    const { edl } = planDayBreakdown({ clips: clips(push), options: opts("day-breakdown", { subtitle: true }), soundId: SOUND, seed: 7 });
    const cuts = edlCutTimes(edl);
    expect(edl.texts[0]).toMatchObject({ text: "Push Day", startS: 0, endS: cuts[0] });
    expect(edl.texts[1]).toMatchObject({ text: "Full Workout", startS: 0, endS: cuts[0], y: TEMPLATE_TEXT.daySubtitle.y });
    const labels = edl.texts.slice(2);
    labels.forEach((t, i) => {
      expect(t.startS).toBeCloseTo(cuts[i]! + 0.3, 6);
      expect(t.endS).toBe(cuts[i + 1]);
    });
    for (const c of edl.clips.slice(1)) {
      expect(c.outS - c.inS).toBeGreaterThanOrEqual(6 - 1e-6);
      expect(c.outS - c.inS).toBeLessThanOrEqual(8 + 1e-6);
    }
    const D = outputDuration(edl);
    expect(D).toBeGreaterThanOrEqual(35);
    expect(D).toBeLessThanOrEqual(60);
    expectNoWalking(edl, push);
  });

  it("S counts the session's real sets when the job knows them; R only when known; the creator's split names the day", () => {
    const { edl, info } = planDayBreakdown({
      clips: clips(push),
      options: opts("day-breakdown"),
      seed: 1,
      setCounts: { "bench-press": 4 },
      split: { split: [{ name: "Upper A", muscles: ["Chest", "Shoulders", "Triceps"] }, { name: "Lower A", muscles: ["Quads", "Hamstrings"] }] },
    });
    expect(edl.texts[0]!.text).toBe("Upper A Day");
    expect(edl.texts[1]!.text).toBe("Bench Press\n4 × 6");
    expect(info.dayName).toBe("Upper A");
    expect(edl.sound).toBeNull();
    expect(edl.originalVolume).toBe(1);
    // A set too slow to measure (vision says rep on every frame, the motion has no rhythm) has no R: just the name.
    const noRhythm = session(30, "2026-11-30T15:00:00Z", ["squat", "leg-press", "leg-curl", "calf-raise"], 1);
    noRhythm[0] = fixtureClip(30, [["rest", 9]], { at: "2026-11-30T15:00:00Z" });
    noRhythm[0]!.clip.vision = noRhythm[0]!.clip.vision!.map((f) => ({ ...f, activity: "rep" as const, exercise: "squat" }));
    noRhythm[0]!.reps.push([0, 9]);
    const r = planDayBreakdown({ clips: clips(noRhythm), options: opts("day-breakdown", { setsReps: true }), seed: 2 });
    expect(r.info.exercises!.find((x) => x.id === "squat")).toMatchObject({ reps: null, label: "Squat" });
    expect(planDayBreakdown({ clips: clips(push), options: opts("day-breakdown", { setsReps: false }), seed: 1 }).edl.texts[1]!.text).toBe("Bench Press");
  });

  it("without a pose the hook is the hardest rep shot left over (frames never repeat); the outro pose needs a second pose", () => {
    const noPose = session(40, "2026-11-30T15:00:00Z", ["squat", "leg-press", "romanian-deadlift", "leg-curl", "calf-raise"], 2, { repsS: 16 });
    const { edl, info } = planDayBreakdown({ clips: clips(noPose), options: opts("day-breakdown"), seed: 3 });
    expect(info.title).toBe("Leg Day");
    const used = new Map<string, Array<[number, number]>>();
    for (const c of edl.clips) {
      for (const [a, b] of used.get(c.mediaId) ?? []) expect(c.inS >= b || c.outS <= a, `${n(c.mediaId)} repeats`).toBe(true);
      used.set(c.mediaId, [...(used.get(c.mediaId) ?? []), [c.inS, c.outS]]);
    }
    expect(edl.clips[0]!.outS - edl.clips[0]!.inS).toBeCloseTo(3.5, 1);
    expectNoWalking(edl, noPose);
    const pose2 = fixtureClip(90, [["rest", 1], ["pose", 6], ["rest", 1]], { at: "2026-11-30T16:00:00Z", videoType: "physique" });
    const twoPoses = [...push, pose2];
    const withOutro = planDayBreakdown({ clips: clips(twoPoses), options: opts("day-breakdown"), seed: 1 }).edl;
    const [hook, outro] = [withOutro.clips[0]!, withOutro.clips.at(-1)!];
    expect([n(hook.mediaId), n(outro.mediaId)].sort((a, b) => a - b)).toEqual([1, 90]); // the two poses, hook and outro
    const poseOf = (c: { mediaId: string; inS: number; outS: number }) => [push[0]!, pose2].find((x) => x.clip.mediaId === c.mediaId)!.pose[0]!;
    expect(outro.inS).toBeGreaterThanOrEqual(poseOf(outro)[0] - 1.5);
    expect(outro.outS - outro.inS).toBeGreaterThanOrEqual(3);
    expect(outro.outS - outro.inS).toBeLessThanOrEqual(5);
    expect(withOutro.texts.every((t) => t.endS <= edlCutTimes(withOutro).at(-2)! + 1e-6)).toBe(true); // no text on the outro
    const noOutro = planDayBreakdown({ clips: clips(twoPoses), options: opts("day-breakdown", { outro: false }), seed: 1 }).edl;
    expect([1, 90]).not.toContain(n(noOutro.clips.at(-1)!.mediaId));
  });

  it("fails in plain words: fewer than 4 exercises, or none recognised", () => {
    const three = session(60, "2026-11-30T15:00:00Z", ["squat", "leg-press", "leg-curl"], 2);
    expect(() => planDayBreakdown({ clips: clips(three), options: opts("day-breakdown"), seed: 1 })).toThrow(/at least 4 different exercises.*has 3 \(seen: Squat, Leg Press, Leg Curl\)/);
    const unlabelled = session(70, "2026-11-30T15:00:00Z", ["squat", "leg-press", "leg-curl", "calf-raise", "hip-thrust"], 1).map((x) => ({ ...x, clip: { ...x.clip, vision: null } }));
    expect(() => planDayBreakdown({ clips: clips(unlabelled), options: opts("day-breakdown"), seed: 1 })).toThrow(/Couldn't tell which exercises/);
    // Clip names are enough without AI.
    const named = unlabelled.map((x, i) => ({ ...x, clip: { ...x.clip, name: ["Squat.MOV", "leg press.MOV", "Leg curl.MOV", "calf raises.MOV", "hip thrust.MOV"][i]! } }));
    expect(planDayBreakdown({ clips: clips(named), options: opts("day-breakdown"), seed: 1 }).info.title).toBe("Leg Day");
  });

  it("keeps at most 7 exercises in recording order", () => {
    const eight = session(80, "2026-11-30T15:00:00Z", ["bench-press", "incline-dumbbell-press", "cable-fly", "overhead-press", "lateral-raise", "triceps-pushdown", "skull-crusher", "dip"], 1);
    const { info, edl } = planDayBreakdown({ clips: clips(eight), options: opts("day-breakdown"), seed: 1 });
    expect(info.exercises).toHaveLength(7);
    const order = ["bench-press", "incline-dumbbell-press", "cable-fly", "overhead-press", "lateral-raise", "triceps-pushdown", "skull-crusher", "dip"];
    const ids = info.exercises!.map((x) => order.indexOf(x.id));
    expect([...ids].sort((a, b) => a - b)).toEqual(ids);
    expect(outputDuration(edl)).toBeLessThanOrEqual(60);
  });
});

describe("the creator's split with weekdays and exercise names (2026-12-07)", () => {
  // Two push days with the same muscles; a made-up split, not anyone's real program.
  const twoPush = {
    split: [
      { name: "Heavy Push", muscles: ["Chest" as const, "Shoulders" as const, "Triceps" as const], weekday: "thu" as const, exercises: ["Bench Press", "Overhead Press", "Triceps Pushdown"] },
      { name: "Light Push", muscles: ["Chest" as const, "Shoulders" as const, "Triceps" as const], weekday: "mon" as const, exercises: ["Incline Dumbbell Press", "Lateral Raise", "Rope Tricep Pushdowns"] },
    ],
  };
  const ids = ["bench-press", "incline-dumbbell-press", "overhead-press", "lateral-raise", "triceps-pushdown"];

  it("day breakdown: the weekday breaks a tie between two days, and the matched day's own exercise names become the labels", () => {
    const monday = session(800, "2026-11-30T15:00:00Z", ids, 2, { pose: true }); // a Monday
    const a = planDayBreakdown({ clips: clips(monday), options: opts("day-breakdown"), seed: 1, split: twoPush, timeZone: "UTC" });
    expect(a.info.title).toBe("Light Push Day");
    expect(a.edl.texts.some((t) => t.text.startsWith("Rope Tricep Pushdowns"))).toBe(true);
    expect(a.info.exercises!.map((e) => e.name)).toContain("Rope Tricep Pushdowns");
    const thursday = session(820, "2026-12-03T15:00:00Z", ids, 2, { pose: true });
    const b = planDayBreakdown({ clips: clips(thursday), options: opts("day-breakdown"), seed: 1, split: twoPush, timeZone: "UTC" });
    expect(b.info.title).toBe("Heavy Push Day");
    expect(b.edl.texts.some((t) => t.text.startsWith("Triceps Pushdown"))).toBe(true); // Heavy Push's own name for it
    // No split: the vocabulary's names, as before.
    expect(planDayBreakdown({ clips: clips(monday), options: opts("day-breakdown"), seed: 1 }).edl.texts.some((t) => t.text.startsWith("Rope"))).toBe(false);
  });

  it("keeps off the sets a live gym edit shows (avoidClips), whatever the seed; an exercise with no other set keeps it", () => {
    // Each exercise has a 14 s and a 10 s set. Both tie for the day's shot (length counts up to 8 s), so the top-up's
    // guess of the day's set can miss and tonight's gym edit could show the same set; avoidClips gives the plan the last word.
    const t0 = Date.parse("2026-12-02T15:00:00Z");
    const at = (k: number) => new Date(t0 + k * 60_000).toISOString();
    const exs = ["squat", "leg-press", "romanian-deadlift", "leg-curl", "calf-raise"];
    const day = exs.flatMap((ex, k) => [setClip(700 + 2 * k, ex, at(2 * k), 14, { periodS: 1.5 }), setClip(701 + 2 * k, ex, at(2 * k + 1), 10, { periodS: 1.5 })]);
    const second = day.filter((_, i) => i % 2 === 1).map((x) => x.clip.mediaId);
    let tookSecond = 0;
    for (let seed = 1; seed <= 12; seed++) {
      const plain = planDayBreakdown({ clips: clips(day), options: opts("day-breakdown"), seed });
      if (plain.edl.clips.some((c) => second.includes(c.mediaId))) tookSecond++;
      const kept = planDayBreakdown({ clips: clips(day), options: opts("day-breakdown"), seed, avoidClips: second });
      expect(kept.edl.clips.filter((c) => second.includes(c.mediaId)).map((c) => n(c.mediaId)), `seed ${seed}`).toEqual([]);
      expect(kept.info.exercises).toHaveLength(exs.length);
    }
    expect(tookSecond).toBeGreaterThan(0); // without it the plan does show the 10 s sets
    // Both squat sets are shown elsewhere: the day still shows squats (one of them) rather than drop the exercise.
    const squats = day.slice(0, 2).map((x) => x.clip.mediaId);
    const both = planDayBreakdown({ clips: clips(day), options: opts("day-breakdown"), seed: 1, avoidClips: squats });
    expect(both.edl.clips.some((c) => squats.includes(c.mediaId))).toBe(true);
    expect((both.info.exercises ?? []).map((x) => x.name)).toContain("Squat");
  });

  it("dayNameFor / sessionHints / labelNamer: a clip name's day word and the creator's names, pure", () => {
    const hints = sessionHints([{ recordedAt: "2026-12-03T15:00:00Z", name: "pull day 3.mov", folder: null }], "UTC");
    expect(hints).toEqual({ weekday: "thu", dayWord: "Pull" });
    expect(sessionHints([{ recordedAt: null, name: null, folder: "Leg day" }], "UTC", "2026-12-01")).toEqual({ weekday: "tue", dayWord: "Leg" });
    expect(weekdayOf("2026-12-07T05:00:00Z", "UTC")).toBe("mon");
    expect(weekdayOf("nope")).toBeNull();
    const nameOf = labelNamer(twoPush, 1);
    expect(nameOf(exerciseById("triceps-pushdown")!)).toBe("Rope Tricep Pushdowns");
    expect(nameOf(exerciseById("squat")!)).toBe("Squat");
    expect(labelNamer(null)(exerciseById("triceps-pushdown")!)).toBe("Triceps Pushdown");
    expect(dayNameFor([{ id: "face-pull", sets: 3 }], twoPush, { weekday: "thu" }).name).toBe("Heavy Push");
  });

  it("split breakdown: two leg days with the same muscles each get their own session (told apart by the exercises), in the split's order", () => {
    const legs = ["Quads" as const, "Hamstrings" as const, "Glutes" as const, "Calves" as const];
    const split = {
      split: [
        { name: "Push", muscles: ["Chest" as const, "Shoulders" as const, "Triceps" as const], weekday: "mon" as const, exercises: ["Bench Press", "Overhead Press", "Triceps Pushdown"] },
        { name: "Strength Legs", muscles: legs, weekday: "tue" as const, exercises: ["Back Squat", "RDL", "Calf Raise"] },
        { name: "Pull", muscles: ["Back" as const, "Biceps" as const], weekday: "wed" as const, exercises: ["Lat Pulldown", "Barbell Row", "Dumbbell Curl"] },
        { name: "Jump Legs", muscles: legs, weekday: "fri" as const, exercises: ["Box Jump", "Skater Jump", "Broad Jump"] },
      ],
    };
    const week = [
      ...session(900, "2026-11-23T15:00:00Z", ["bench-press", "overhead-press", "triceps-pushdown"], 2),
      ...session(910, "2026-11-24T15:00:00Z", ["squat", "romanian-deadlift", "calf-raise"], 2),
      ...session(920, "2026-11-25T15:00:00Z", ["lat-pulldown", "barbell-row", "dumbbell-curl"], 2),
      ...session(930, "2026-11-27T15:00:00Z", ["box-jump", "skater-jump", "broad-jump"], 2),
    ];
    const { info } = planSplitBreakdown({ clips: clips(week), options: opts("split-breakdown"), seed: 3, timeZone: "UTC", split });
    expect(info.days!.map((d) => [d.name, d.day])).toEqual([
      ["Push", "2026-11-23"],
      ["Strength Legs", "2026-11-24"],
      ["Pull", "2026-11-25"],
      ["Jump Legs", "2026-11-27"],
    ]);
  });
});

describe("split breakdown (F33)", () => {
  const days = [
    session(100, "2026-11-24T15:00:00Z", ["bench-press", "overhead-press", "triceps-pushdown"], 2),
    session(200, "2026-11-25T15:00:00Z", ["lat-pulldown", "barbell-row", "dumbbell-curl"], 2),
    session(300, "2026-11-26T15:00:00Z", ["squat", "romanian-deadlift", "calf-raise"], 2),
    session(400, "2026-11-28T15:00:00Z", ["incline-dumbbell-press", "lateral-raise", "skull-crusher"], 1),
  ];
  const all = days.flat();

  it("golden: title over a 2-shot hook, Day N + muscle pill per day, flashes, a running tally; ends on a 1.5 s set", () => {
    const { edl, info } = planSplitBreakdown({ clips: clips(all), options: opts("split-breakdown"), soundId: SOUND, seed: 3, timeZone: "UTC" });
    expect(shots(edl)).toEqual([
      [100, 3.2, 4.5],
      [200, 3.2, 4.5],
      [100, 11.1, 12.567],
      [103, 3.2, 4.667],
      [104, 7, 8.467],
      [200, 13, 14.467],
      [202, 7, 8.467],
      [204, 3.2, 4.667],
      [300, 9, 10.467],
      [303, 7, 8.467],
      [304, 7, 8.467],
      [400, 9, 10.467],
      [401, 13, 14.467],
      [402, 11, 12.5],
    ]);
    expect(texts(edl)).toEqual([
      [0, 2.6, 0.2, "My 4-Day Workout Split"],
      [2.6, 7.001, 0.18, "Day 1"],
      [2.6, 7.001, 0.245, "Chest / Shoulders / Triceps"],
      [2.6, 7.001, 0.72, "2 – CHEST"],
      [4.067, 7.001, 0.76, "2 – SHOULDERS"],
      [5.534, 7.001, 0.8, "2 – TRICEPS"],
      [7.001, 11.402, 0.18, "Day 2"],
      [7.001, 11.402, 0.245, "Back / Biceps"],
      [7.001, 11.402, 0.72, "4 – BACK"],
      [9.935, 11.402, 0.76, "2 – BICEPS"],
      [11.402, 15.803, 0.18, "Day 3"],
      [11.402, 15.803, 0.245, "Quads / Hamstrings / Calves"],
      [11.402, 15.803, 0.72, "2 – QUADS"],
      [12.869, 15.803, 0.76, "2 – HAMSTRINGS"],
      [14.336, 15.803, 0.8, "2 – CALVES"],
      [15.803, 20.237, 0.18, "Day 4"],
      [15.803, 20.237, 0.245, "Chest / Shoulders / Triceps"],
      [15.803, 20.237, 0.72, "1 – CHEST"],
      [17.27, 20.237, 0.76, "1 – SHOULDERS"],
      [18.737, 20.237, 0.8, "1 – TRICEPS"],
    ]);
    // Looks: bold white outline everywhere; the pill is a white box with black text.
    for (const t of edl.texts) expect(t).toMatchObject({ style: "bold", font: "classic" });
    expect(edl.texts.filter((t) => t.bg === "box").every((t) => t.bgColor === "#FFFFFF" && t.color === "#000000" && / \/ |^[A-Z][a-z]+$/.test(t.text))).toBe(true);
    expect(edl.texts.filter((t) => t.bg !== "box").every((t) => t.bg === "outline" && t.color === "#FFFFFF")).toBe(true);
    expect(edl).toMatchObject({ sound: { soundId: SOUND, offsetS: 0, volume: 0.8 }, originalVolume: 0.1, coverS: 0.4 });
    expect(info.days!.map((d) => [d.n, d.day, d.name, d.exercises.length])).toEqual([
      [1, "2026-11-24", "Push", 3],
      [2, "2026-11-25", "Back & Biceps", 3],
      [3, "2026-11-26", "Leg", 3],
      [4, "2026-11-28", "Push", 3],
    ]);
    expect(captionTemplateFor(info)).toEqual({ kind: "split-breakdown", days: 4 });
  });

  it("rules: hook shots 1.2–1.4 s, flashes 1.2–2.0 s of different exercises, last 1.4–1.6 s, hard cuts, never walking", () => {
    const { edl, info } = planSplitBreakdown({ clips: clips(all), options: opts("split-breakdown"), seed: 11, timeZone: "UTC" });
    const lens = edl.clips.map((c) => c.outS - c.inS);
    expect(lens.slice(0, 2).every((l) => l >= 1.2 - 1e-6 && l <= 1.4 + 1e-6)).toBe(true);
    expect(lens.slice(2).every((l) => l >= 1.2 - 1e-6 && l <= 2 + 1e-6)).toBe(true);
    expect(lens.at(-1)!).toBeGreaterThanOrEqual(1.4);
    expect(lens.at(-1)!).toBeLessThanOrEqual(1.6);
    expect(edl.clips.every((c) => c.speed === 1)).toBe(true);
    for (const d of info.days!) expect(new Set(d.exercises).size).toBe(d.exercises.length);
    expectNoWalking(edl, all);
  });

  it("the tally accumulates per day with the day's real set counts (from the job when it knows more)", () => {
    const keys = ["day:2026-11-24:1", "day:2026-11-25:1", "day:2026-11-26:1", "day:2026-11-28:1"];
    const { edl, info } = planSplitBreakdown({
      clips: clips(all),
      options: opts("split-breakdown"),
      seed: 3,
      timeZone: "UTC",
      sessionSetCounts: { [keys[0]!]: { "bench-press": 5, "overhead-press": 3 }, [keys[1]!]: { "barbell-row": 4 } },
    });
    expect(info.days![0]!.tally).toEqual(["5 – CHEST", "3 – SHOULDERS", "2 – TRICEPS"]);
    expect(info.days![1]!.tally).toEqual(["6 – BACK", "2 – BICEPS"]);
    // Each line appears with the first flash of its muscle and stays to the day's end, stacked in the lower third.
    const day1 = edl.texts.filter((t) => / – /.test(t.text) && t.endS === edl.texts.find((x) => x.text === "Day 1")!.endS);
    expect(day1.map((t) => t.y)).toEqual([0.72, 0.76, 0.8]);
    expect(day1.every((t) => t.y! >= 0.7 && t.y! <= 0.85)).toBe(true);
    expect(day1.map((t) => t.startS)).toEqual([...day1.map((t) => t.startS)].sort((a, b) => a - b));
    // Off: no tally at all.
    const off = planSplitBreakdown({ clips: clips(all), options: opts("split-breakdown", { tally: false }), seed: 3, timeZone: "UTC" });
    expect(off.edl.texts.some((t) => / – /.test(t.text))).toBe(false);
  });

  it("the creator's split orders the days (one session each); 6 days run 25–32 s", () => {
    const split = { split: [{ name: "Legs", muscles: ["Quads", "Hamstrings", "Calves"] as const }, { name: "Push", muscles: ["Chest", "Shoulders", "Triceps"] as const }, { name: "Pull", muscles: ["Back", "Biceps"] as const }] };
    const { info } = planSplitBreakdown({ clips: clips(all), options: opts("split-breakdown"), seed: 3, timeZone: "UTC", split: { split: split.split.map((d) => ({ ...d, muscles: [...d.muscles] })) } });
    expect(info.days!.map((d) => [d.name, d.day])).toEqual([
      ["Legs", "2026-11-26"],
      ["Push", "2026-11-28"], // the newest push day
      ["Pull", "2026-11-25"],
    ]);
    const six = [
      ...all,
      ...session(500, "2026-11-29T15:00:00Z", ["hack-squat", "leg-extension", "leg-curl"], 2),
      ...session(600, "2026-11-30T15:00:00Z", ["pull-up", "seated-cable-row", "hammer-curl"], 2),
      ...session(700, "2026-12-01T15:00:00Z", ["chest-supported-row", "face-pull"], 2),
    ];
    const r = planSplitBreakdown({ clips: clips(six), options: opts("split-breakdown"), seed: 3, timeZone: "UTC" });
    expect(r.info.days).toHaveLength(6);
    expect(r.edl.texts[0]!.text).toBe("My 6-Day Workout Split");
    expect(r.info.days![0]!.day).toBe("2026-11-25"); // the newest six, oldest first
    expect(outputDuration(r.edl)).toBeGreaterThanOrEqual(25);
    expect(outputDuration(r.edl)).toBeLessThanOrEqual(32);
    expect(r.edl.texts.length).toBeLessThanOrEqual(60);
  });

  it("fails in plain words with fewer than 3 training days of 2+ exercises", () => {
    const two = [...days[0]!, ...days[1]!, ...session(900, "2026-11-27T15:00:00Z", ["squat"], 3)];
    expect(() => planSplitBreakdown({ clips: clips(two), options: opts("split-breakdown"), seed: 1, timeZone: "UTC" })).toThrow(/at least 3 training days with 2 different exercises each.*These clips have 2/);
  });
});

describe("templates never name a place", () => {
  it("every label comes from the vocabulary or the split; vision exercise text outside the vocabulary never reaches a label", () => {
    const s = session(1, "2026-11-30T15:00:00Z", ["bench-press", "incline-dumbbell-press", "overhead-press", "lateral-raise"], 1);
    const tainted: TemplateClip[] = clips(s).map((c) => ({ ...c, vision: c.vision!.map((f) => ({ ...f, exercise: f.exercise ? `${f.exercise}` : "Main Street gym" })) }));
    tainted.push({ ...tainted[0]!, mediaId: uuid(77), vision: tainted[0]!.vision!.map((f) => ({ ...f, exercise: "Downtown Fitness Club" })), name: "Downtown.MOV" });
    const { edl } = planDayBreakdown({ clips: tainted, options: opts("day-breakdown"), seed: 1 });
    for (const t of edl.texts) expect(t.text).not.toMatch(/street|downtown|fitness|club|gym/i);
  });
});
