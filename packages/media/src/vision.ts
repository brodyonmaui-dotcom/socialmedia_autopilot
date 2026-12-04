/**
 * Vision labels for rep detection (F31, docs/design/F30-F32.md), the pure side: frame times, the ffmpeg argv for one
 * 360 px frame, the cached shape (media_analysis.summary.vision) and the per-sample "blocked" mask the planner uses.
 * Import-free; the frame grab itself is vision-frames.ts (node), the Haiku call is packages/research vision-ai.ts.
 *
 * Frames come from the already-stripped library file and are written as bare JPEGs (`-map_metadata -1`, bitexact),
 * so no EXIF/GPS can reach the model (CLAUDE.md location boundary). Labels are an enum plus an optional exercise id
 * from the fixed vocabulary (@autopilot/core EXERCISES, F33); the labeller's prompt forbids places and its output is
 * linted before it is cached.
 *
 * F33 (version 2): the activity "posing" (hooks and outros) and exercise ids from the vocabulary. Labels cached under
 * version 1 read as absent, so a clip is labelled again the next time an edit or the background tick needs it.
 */
import { exerciseById, matchExercise, type Exercise } from "@autopilot/core";

export const VISION_VERSION = 2;
export const VISION_FRAME_COUNT = 6;
/** Frame width in px (the long side follows the clip's aspect). */
export const VISION_WIDTH = 360;
export const VISION_ACTIVITIES = ["rep", "rest", "walking", "setup", "posing", "other"] as const;
export type VisionActivity = (typeof VISION_ACTIVITIES)[number];
export const VISION_EXERCISE_MAX = 40;

export interface VisionFrame {
  /** Seconds into the clip. */
  t: number;
  activity: VisionActivity;
  /** An exercise id from @autopilot/core EXERCISES (version 2), absent when unclear. */
  exercise?: string;
}

/** Cached in media_analysis.summary.vision. `key` = the file it was made from (r2_key), so a replaced file is re-labelled. */
export interface VisionLabels {
  v: typeof VISION_VERSION;
  key: string;
  model: string;
  costCents: number;
  frames: VisionFrame[];
  at: string;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

/** Evenly spaced frame times, clear of the first/last moment (pure). */
export function visionFrameTimes(durationS: number, n: number = VISION_FRAME_COUNT): number[] {
  if (!Number.isFinite(durationS) || durationS <= 0 || n < 1) return [];
  return Array.from({ length: n }, (_, k) => r2((durationS * (k + 0.5)) / n));
}

/**
 * ffmpeg argv for one frame (pure): input seek, one video frame, 360 px wide, every metadata/stream but the picture
 * dropped, bitexact JPEG (the image2 muxer writes a bare JFIF: no EXIF, no GPS).
 */
export function visionFrameArgs(input: string, output: string, atS: number): string[] {
  const at = Number.isFinite(atS) && atS > 0 ? String(Math.round(atS * 1000) / 1000) : "0";
  return [
    "-v", "error", "-y", "-ss", at, "-i", input,
    "-map_metadata", "-1", "-map_chapters", "-1", "-an", "-sn", "-dn",
    "-fflags", "+bitexact", "-flags:v", "+bitexact",
    "-frames:v", "1", "-vf", `scale=${VISION_WIDTH}:-2`, "-pix_fmt", "yuvj420p", "-q:v", "5", "-f", "image2", output,
  ]; // prettier-ignore
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A cached label set read back from jsonb; null when absent, malformed, another version, or made from another file. */
export function asVisionLabels(v: unknown, key?: string | null): VisionLabels | null {
  if (!isObj(v) || v.v !== VISION_VERSION || typeof v.key !== "string" || typeof v.model !== "string") return null;
  if (key != null && v.key !== key) return null;
  if (!Array.isArray(v.frames) || v.frames.length > 24) return null;
  const frames: VisionFrame[] = [];
  for (const f of v.frames) {
    if (!isObj(f) || typeof f.t !== "number" || !Number.isFinite(f.t) || !(VISION_ACTIVITIES as readonly unknown[]).includes(f.activity)) return null;
    const ex = typeof f.exercise === "string" && f.exercise.trim() ? f.exercise.trim().slice(0, VISION_EXERCISE_MAX) : undefined;
    frames.push({ t: f.t, activity: f.activity as VisionActivity, ...(ex ? { exercise: ex } : {}) });
  }
  const cost = Number(v.costCents);
  return { v: VISION_VERSION, key: v.key, model: v.model, costCents: Number.isFinite(cost) && cost >= 0 ? cost : 0, frames, at: typeof v.at === "string" ? v.at : "" };
}

/**
 * Per motion sample: true where a frame labelled one of `kinds` sits within ±padS (pure). The planner drops windows
 * that touch a blocked sample ("walking"/"setup" with requireReps, "walking" with avoidTransitions).
 */
export function visionBlockedMask(frames: readonly VisionFrame[], samples: number, fps: number, kinds: readonly VisionActivity[], padS = 0.6): boolean[] {
  const out = new Array<boolean>(samples).fill(false);
  if (!(fps > 0)) return out;
  for (const f of frames) {
    if (!kinds.includes(f.activity)) continue;
    const a = Math.max(0, Math.floor((f.t - padS) * fps));
    const b = Math.min(samples, Math.ceil((f.t + padS) * fps));
    for (let i = a; i < b; i++) out[i] = true;
  }
  return out;
}

/** Per motion sample: true within ±padS of a frame labelled "rep" (pure). Lets slow reps through when the rhythm is too slow to measure. */
export function visionRepMask(frames: readonly VisionFrame[], samples: number, fps: number, padS = 1): boolean[] {
  return visionBlockedMask(frames, samples, fps, ["rep"], padS);
}

/**
 * The clip's exercise (pure): the id most frames name (frames labelled "rep" count double; ties go to the earliest),
 * else what the clip's file or folder name says ("incline db press 2.MOV"), else null. Vision ids outside the
 * vocabulary are ignored.
 */
export function clipExercise(frames: readonly VisionFrame[] | null | undefined, ...names: Array<string | null | undefined>): Exercise | null {
  const votes = new Map<string, { n: number; first: number }>();
  (frames ?? []).forEach((f, i) => {
    const e = f.exercise ? (exerciseById(f.exercise) ?? matchExercise(f.exercise)) : null;
    if (!e) return;
    const v = votes.get(e.id) ?? { n: 0, first: i };
    v.n += f.activity === "rep" ? 2 : 1;
    votes.set(e.id, v);
  });
  const best = [...votes.entries()].sort((a, b) => b[1].n - a[1].n || a[1].first - b[1].first)[0];
  if (best) return exerciseById(best[0]);
  for (const n of names) {
    const e = matchExercise(n);
    if (e) return e;
  }
  return null;
}

/** Stretches around frames labelled "posing", ±padS, merged, inside [0, durationS] (seconds; pure). */
export function posingWindows(frames: readonly VisionFrame[] | null | undefined, durationS: number, padS = 1.5): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  const ts = (frames ?? []).filter((f) => f.activity === "posing").map((f) => f.t).sort((a, b) => a - b);
  for (const t of ts) {
    const a = Math.max(0, t - padS);
    const b = Math.min(durationS, t + padS);
    if (b <= a) continue;
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out.map(([a, b]) => [r2(a), r2(b)]);
}
