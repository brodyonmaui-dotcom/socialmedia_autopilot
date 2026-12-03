import { seededRandom } from "../edit-hooks.js";
import type { TemplateClip } from "../templates.js";
import type { VisionFrame } from "../vision.js";

/**
 * Synthetic "understanding data" for the F33 template tests (10 fps motion profiles + vision frames): sets of reps
 * (a rhythm), walking between machines (a high random walk, no rhythm), rest (still) and posing (still, bright).
 * No footage, no places.
 */
export const FPS = 10;
export const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const gauss = (r: () => number) => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
export type Part = ["rest" | "walk" | "reps" | "pose", number];

export interface FixtureClip {
  clip: TemplateClip;
  /** Stretches per kind (seconds). */
  reps: Array<[number, number]>;
  walk: Array<[number, number]>;
  pose: Array<[number, number]>;
}

/**
 * A clip from parts. `exercise` labels the frames inside rep stretches (the vision labels); walking frames are
 * labelled "walking", pose frames "posing". `periodS` is the rep rhythm.
 */
export function fixtureClip(n: number, parts: Part[], o: { exercise?: string | null; at: string; periodS?: number; seed?: number; name?: string; videoType?: "workout" | "physique"; vision?: boolean }): FixtureClip {
  const r = seededRandom(o.seed ?? n);
  const P = o.periodS ?? 2;
  const motion: number[] = [];
  const luma: number[] = [];
  const out: FixtureClip = { clip: null as never, reps: [], walk: [], pose: [] };
  let walk = 11;
  for (const [kind, d] of parts) {
    const start = motion.length / FPS;
    for (let i = 0; i < Math.round(d * FPS); i++) {
      const t = motion.length / FPS;
      if (kind === "rest") motion.push(0.4 + 0.1 * Math.abs(gauss(r)));
      else if (kind === "pose") motion.push(0.3 + 0.05 * Math.abs(gauss(r)));
      else if (kind === "walk") {
        walk += 0.9 * gauss(r) - 0.08 * (walk - 11);
        motion.push(Math.max(4, walk + 0.8 * gauss(r)));
      } else motion.push(4 + 3 * Math.sin((2 * Math.PI * (t - start)) / P - Math.PI / 2) + 0.3 * gauss(r));
      luma.push(kind === "pose" ? 150 : 110);
    }
    const key = kind === "reps" ? "reps" : kind === "walk" ? "walk" : kind === "pose" ? "pose" : null;
    if (key) out[key].push([start, motion.length / FPS]);
  }
  const durationS = motion.length / FPS;
  // Six frames like the labeller's, at (k + 0.5) / 6 of the clip.
  const frames: VisionFrame[] = Array.from({ length: 6 }, (_, k) => {
    const t = Math.round(((durationS * (k + 0.5)) / 6) * 100) / 100;
    const inside = (xs: Array<[number, number]>) => xs.some(([a, b]) => t >= a && t < b);
    if (inside(out.reps)) return { t, activity: "rep" as const, ...(o.exercise ? { exercise: o.exercise } : {}) };
    if (inside(out.walk)) return { t, activity: "walking" as const };
    if (inside(out.pose)) return { t, activity: "posing" as const };
    return { t, activity: "rest" as const };
  });
  out.clip = {
    mediaId: uuid(n),
    durationS,
    motion: motion.map((v) => Math.round(v * 100) / 100),
    luma,
    fps: FPS,
    createdAt: o.at,
    name: o.name ?? `IMG_${1000 + n}.MOV`,
    folder: null,
    videoType: o.videoType ?? "workout",
    vision: o.vision === false ? null : frames,
  };
  return out;
}

/** A set: walk in, reps, walk away (the shape the creator's clips have). */
export const setClip = (n: number, exercise: string | null, at: string, repsS = 12, o: { periodS?: number; name?: string; vision?: boolean } = {}) =>
  fixtureClip(n, [["walk", 3], ["reps", repsS], ["rest", 2], ["walk", 3]], { exercise, at, ...o });
export const poseClip = (n: number, at: string) => fixtureClip(n, [["rest", 1], ["pose", 6], ["rest", 1]], { at, videoType: "physique" });

/** One session: clips 1 minute apart from `start` (ISO), exercises in order, `sets` clips each. */
export function session(base: number, start: string, exercises: string[], sets = 2, o: { pose?: boolean; repsS?: number; periodS?: number } = {}): FixtureClip[] {
  const t0 = Date.parse(start);
  const at = (k: number) => new Date(t0 + k * 60_000).toISOString();
  const out: FixtureClip[] = [];
  let k = 0;
  if (o.pose) out.push(poseClip(base + k, at(k++)));
  for (const ex of exercises) for (let s = 0; s < sets; s++) out.push(setClip(base + k, ex, at(k++), o.repsS ?? 12 - s, { periodS: o.periodS }));
  return out;
}
