/**
 * The drop of a sound (F33, docs/design/F33.md "Gym edit"): the largest short-term energy step, where the music kicks
 * in. A gym edit sets its sound's offset so the drop lands at 20–50 % of the clip (never a speed change). Plain
 * TypeScript on the same decode as beats.ts (s16le mono 22050). Cached next to the beat grid in `sounds.beat_drop`
 * (migration 0023) by the auto-edit job the first time a gym edit uses the sound. The offset maths (pure, web-safe)
 * is `dropOffset` in templates.ts.
 */
import { BEAT_MAX_S, BEAT_SR, decodePcm, pcmFromS16le } from "./beats.js";

/** Energy frames (seconds). */
export const DROP_FRAME_S = 0.05;
/** Seconds of sound compared before and after a candidate. */
export const DROP_WINDOW_S = 1.5;
/** A step must lift the energy by at least this much (dB) to count as a drop. */
export const DROP_MIN_DB = 4;

export interface SoundDrop {
  v: 1;
  /** Seconds into the sound, or null: no clear drop. */
  t: number | null;
  /** The step's size in dB (0 when none). */
  stepDb: number;
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;

/** Mean power per frame (pure). */
export function energyFrames(samples: Float32Array, sr: number = BEAT_SR, frameS: number = DROP_FRAME_S): Float64Array {
  const len = Math.max(1, Math.round(sr * frameS));
  const n = Math.floor(samples.length / len);
  const out = new Float64Array(n);
  for (let f = 0; f < n; f++) {
    let s = 0;
    for (let i = f * len; i < (f + 1) * len; i++) s += samples[i]! * samples[i]!;
    out[f] = s / len;
  }
  return out;
}

const dB = (p: number) => 10 * Math.log10(p + 1e-10);

/**
 * The drop (pure): for every frame with a full window on both sides, the power after it over the power before it (in
 * dB); the largest step at or above DROP_MIN_DB wins, and the cut is then placed on the frame inside ±half a window
 * where the smoothed energy rises most. No step that big → t null.
 */
export function detectDrop(samples: Float32Array, sr: number = BEAT_SR, opts: { windowS?: number; minDb?: number } = {}): SoundDrop {
  const frameS = DROP_FRAME_S;
  const e = energyFrames(samples, sr, frameS);
  const W = Math.max(2, Math.round((opts.windowS ?? DROP_WINDOW_S) / frameS));
  const minDb = opts.minDb ?? DROP_MIN_DB;
  const none: SoundDrop = { v: 1, t: null, stepDb: 0 };
  if (e.length < 2 * W + 1) return none;
  const pre = [0];
  for (const v of e) pre.push(pre[pre.length - 1]! + v);
  const mean = (a: number, b: number) => (pre[b]! - pre[a]!) / Math.max(1, b - a);
  let best = -Infinity;
  let at = -1;
  for (let i = W; i + W <= e.length; i++) {
    const step = dB(mean(i, i + W)) - dB(mean(i - W, i));
    if (step > best + 1e-9) {
      best = step;
      at = i;
    }
  }
  if (at < 0 || !(best >= minDb)) return none;
  // Sharpen: the biggest frame-to-frame rise of a 3-frame smoothed energy near the candidate.
  const sm = (i: number) => dB(mean(Math.max(0, i - 1), Math.min(e.length, i + 2)));
  let cut = at;
  let rise = -Infinity;
  for (let i = Math.max(1, at - Math.floor(W / 2)); i <= Math.min(e.length - 1, at + Math.floor(W / 2)); i++) {
    const r = sm(i) - sm(i - 1);
    if (r > rise + 1e-9) {
      rise = r;
      cut = i;
    }
  }
  return { v: 1, t: r3(cut * frameS), stepDb: Math.round(best * 10) / 10 };
}

/** A cached drop read back from jsonb (else null → measure). */
export function asSoundDrop(v: unknown): SoundDrop | null {
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  if (o.v !== 1 || typeof o.stepDb !== "number" || !(o.t === null || (typeof o.t === "number" && Number.isFinite(o.t) && o.t >= 0))) return null;
  return { v: 1, t: o.t as number | null, stepDb: o.stepDb };
}

/** Decode with ffmpeg, then detect (the caller holds the ffmpeg gate). */
export async function analyzeSoundDrop(input: string, opts: { timeoutMs?: number } = {}): Promise<SoundDrop> {
  const pcm = pcmFromS16le(await decodePcm(input, BEAT_MAX_S, opts.timeoutMs ?? 120_000));
  return detectDrop(pcm, BEAT_SR);
}
