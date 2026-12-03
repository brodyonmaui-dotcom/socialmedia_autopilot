import { describe, expect, it } from "vitest";
import { AutoEditPlanError, planAutoEdit, type AutoEditClip } from "../autoedit.js";
import { outputDuration, parseEdl, type Edl } from "../edl.js";
import { seededRandom } from "../edit-hooks.js";
import { DEFAULT_EDITOR_RULES, type EditorRules } from "../feedback.js";
import { DEFAULT_STYLES, type EditStyle } from "../style.js";

/**
 * F31 planner rules on synthetic motion profiles (10 fps): sets of reps (a rhythm), walking between machines (a
 * random walk at a high level: lots of change, no rhythm) and rest (still). Without rules the "action" pick takes
 * the walking, because it moves most; with requireReps / avoidTransitions it never does.
 */
const FPS = 10;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const gauss = (r: () => number) => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
type Part = ["rest" | "walk" | "reps", number];

/** A clip from parts; returns the clip and its reps / walking stretches (seconds). */
function clip(n: number, parts: Part[], seed = n) {
  const r = seededRandom(seed);
  const motion: number[] = [];
  const stretches: Record<"rest" | "walk" | "reps", Array<[number, number]>> = { rest: [], walk: [], reps: [] };
  let walk = 11;
  for (const [kind, d] of parts) {
    const start = motion.length / FPS;
    for (let i = 0; i < Math.round(d * FPS); i++) {
      const t = motion.length / FPS;
      if (kind === "rest") motion.push(0.4 + 0.1 * Math.abs(gauss(r)));
      else if (kind === "walk") {
        walk += 0.9 * gauss(r) - 0.08 * (walk - 11); // wanders around a high level, no rhythm
        motion.push(Math.max(4, walk + 0.8 * gauss(r)));
      }
      else motion.push(4 + 3 * Math.sin((2 * Math.PI * t) / 1.6) + 0.4 * gauss(r));
    }
    stretches[kind].push([start, motion.length / FPS]);
  }
  const c: AutoEditClip = {
    mediaId: id(n),
    durationS: motion.length / FPS,
    motion: motion.map((v) => Math.round(v * 100) / 100),
    luma: motion.map(() => 110),
    createdAt: `2026-11-20T10:${String(10 + n).padStart(2, "0")}:00Z`,
    name: `IMG_${n}.MOV`,
  };
  return { c, ...stretches };
}

/** Walk in, a set, walk to the next machine, a short rest. */
const gymClips = (repsS = 10, count = 4) => Array.from({ length: count }, (_, k) => clip(k + 1, [["walk", 5], ["reps", repsS], ["walk", 5], ["rest", 3]]));
const W: EditStyle = { ...DEFAULT_STYLES.workout, music: { mode: "none" } };
const rules = (o: Partial<EditorRules>): EditorRules => ({ ...DEFAULT_EDITOR_RULES, ...o });

/** Each shot as a source window. */
const shots = (edl: Edl) => edl.clips.map((c) => ({ mediaId: c.mediaId, a: c.inS, b: c.outS }));
const overlap = (a: number, b: number, s: [number, number]) => Math.max(0, Math.min(b, s[1]) - Math.max(a, s[0]));
const inside = (a: number, b: number, s: [number, number], tol: number) => a >= s[0] - tol && b <= s[1] + tol;

describe("planAutoEdit with editor rules (F31)", () => {
  const set = gymClips();
  const byId = new Map(set.map((x) => [x.c.mediaId, x]));
  const walkOverlap = (edl: Edl) => shots(edl).reduce((sum, s) => sum + byId.get(s.mediaId)!.walk.reduce((w, st) => w + overlap(s.a, s.b, st), 0), 0);

  it("without rules the most-motion pick takes the walking (the problem the creator saw)", () => {
    const edl = planAutoEdit({ style: W, clips: set.map((x) => x.c), seed: 7 });
    expect(walkOverlap(edl)).toBeGreaterThan(3);
  });

  it("requireReps: every shot sits inside a set; no transition window is chosen; length stays inside lengthS", () => {
    for (const seed of [1, 7, 42]) {
      const edl = planAutoEdit({ style: W, clips: set.map((x) => x.c), seed, rules: rules({ requireReps: true }) });
      expect(parseEdl(edl).ok).toBe(true);
      for (const s of shots(edl)) {
        const x = byId.get(s.mediaId)!;
        expect(x.reps.some((st) => inside(s.a, s.b, st, 0.55)), `${seed}: ${s.a}–${s.b}`).toBe(true);
      }
      expect(walkOverlap(edl)).toBeLessThan(1);
      const D = outputDuration(edl);
      expect(D).toBeGreaterThanOrEqual(W.lengthS[0] - 0.75);
      expect(D).toBeLessThanOrEqual(W.lengthS[1]);
    }
  });

  it("requireReps with little rep footage: a shorter edit (never padded), down to lengthS[0]", () => {
    const few = gymClips(8, 3); // 24 s of reps: the 15–30 s style shortens to what the reps allow
    const ids = new Map(few.map((x) => [x.c.mediaId, x]));
    for (const seed of [2, 3, 4]) {
      const edl = planAutoEdit({ style: W, clips: few.map((x) => x.c), seed, rules: rules({ requireReps: true }) });
      const D = outputDuration(edl);
      expect(D).toBeGreaterThanOrEqual(W.lengthS[0] - 0.75);
      expect(D).toBeLessThanOrEqual(24);
      for (const s of shots(edl)) expect(ids.get(s.mediaId)!.reps.some((st) => inside(s.a, s.b, st, 0.55))).toBe(true);
    }
  });

  it("requireReps with too few reps fails with a plain reason instead of padding with walking", () => {
    const tiny = gymClips(6, 2); // 12 s of reps for a 15 s minimum
    expect(() => planAutoEdit({ style: W, clips: tiny.map((x) => x.c), seed: 1, rules: rules({ requireReps: true }) })).toThrow(AutoEditPlanError);
    expect(() => planAutoEdit({ style: W, clips: tiny.map((x) => x.c), seed: 1, rules: rules({ requireReps: true }) })).toThrow(/Not enough reps found in these clips/);
    // Only walking and rest: nothing qualifies at all.
    const none = [clip(30, [["walk", 12], ["rest", 4], ["walk", 12]])];
    expect(() => planAutoEdit({ style: W, clips: none.map((x) => x.c), seed: 1, rules: rules({ requireReps: true }) })).toThrow(/Not enough reps/);
    // The same clips without the rule still make an edit (the old behaviour).
    expect(() => planAutoEdit({ style: W, clips: tiny.map((x) => x.c), seed: 1 })).not.toThrow();
  });

  it("avoidTransitions: the walking is dropped; the sets (and rest) may be used", () => {
    for (const seed of [5, 6]) {
      const edl = planAutoEdit({ style: W, clips: set.map((x) => x.c), seed, rules: rules({ avoidTransitions: true }) });
      expect(walkOverlap(edl)).toBeLessThan(1.5);
      expect(outputDuration(edl)).toBeGreaterThanOrEqual(W.lengthS[0] - 0.75);
    }
  });

  it("vision labels: with requireReps no shot reaches a frame labelled walking or setup", () => {
    // 40 s of steady rhythm (motion alone says: all reps), but the camera saw walking at 12 s and setup at 30 s.
    const x = clip(40, [["reps", 40]]);
    const vision = [
      { t: 3, activity: "rep" as const, exercise: "squat" },
      { t: 12, activity: "walking" as const },
      { t: 21, activity: "rep" as const },
      { t: 30, activity: "setup" as const },
    ];
    for (const seed of [1, 2, 3]) {
      const edl = planAutoEdit({ style: { ...W, lengthS: [10, 20] }, clips: [{ ...x.c, vision }], seed, rules: rules({ requireReps: true }) });
      for (const s of shots(edl)) {
        expect(overlap(s.a, s.b, [11.4, 12.6]), `${s.a}–${s.b}`).toBe(0);
        expect(overlap(s.a, s.b, [29.4, 30.6]), `${s.a}–${s.b}`).toBe(0);
      }
    }
  });

  it("avoidSourceIds: those clips are never used; when every clip is left out it says so", () => {
    const skip = set[1]!.c.mediaId;
    const edl = planAutoEdit({ style: W, clips: set.map((x) => x.c), seed: 3, rules: rules({ avoidSourceIds: [skip] }) });
    expect(edl.clips.some((c) => c.mediaId === skip)).toBe(false);
    expect(() => planAutoEdit({ style: W, clips: [set[1]!.c], seed: 3, rules: rules({ avoidSourceIds: [skip] }) })).toThrow(/leave out/);
  });

  it("deterministic for a seed with rules; default rules change nothing", () => {
    const a = planAutoEdit({ style: W, clips: set.map((x) => x.c), seed: 9, rules: rules({ requireReps: true, avoidTransitions: true }) });
    const b = planAutoEdit({ style: W, clips: set.map((x) => x.c), seed: 9, rules: rules({ requireReps: true, avoidTransitions: true }) });
    expect(a).toEqual(b);
    expect(planAutoEdit({ style: W, clips: set.map((x) => x.c), seed: 9, rules: DEFAULT_EDITOR_RULES })).toEqual(planAutoEdit({ style: W, clips: set.map((x) => x.c), seed: 9 }));
  });

  it("the hook text uses the style's font", () => {
    const edl = planAutoEdit({ style: { ...W, hookText: { ...W.hookText, font: "strong" } }, clips: set.map((x) => x.c), hook: "Form first, ego later", seed: 1 });
    expect(edl.texts[0]).toMatchObject({ text: "Form first, ego later", font: "strong" });
  });
});
