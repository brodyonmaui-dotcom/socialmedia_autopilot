/**
 * The drop of a sound (F33, docs/design/F33.md "Gym edit"): where the bass comes in, or else the largest short-term energy step: the music kicks
 * in. A gym edit sets its sound's offset so the drop lands at 20–50 % of the clip (never a speed change). Plain
 * TypeScript on the same decode as beats.ts (s16le mono 22050). Cached next to the beat grid in `sounds.beat_drop`
 * (migration 0023) by the auto-edit job the first time a gym edit uses the sound. The offset maths (pure, web-safe)
 * is `dropOffset` in templates.ts.
 */
import { BEAT_MAX_S, BEAT_SR, decodePcm, pcmFromS16le } from "./beats.js";
import { DROP_V } from "./cloud-sounds.js";

/** Energy frames (seconds). */
export const DROP_FRAME_S = 0.05;
/** Seconds of sound compared before and after a candidate. */
export const DROP_WINDOW_S = 1.5;
/** A step must lift the energy by at least this much (dB) to count as a drop. */
export const DROP_MIN_DB = 4;
/**
 * The bass coming in is a drop even when the whole gets only a little louder: a loud build hides it, and a voice that
 * starts can be the bigger step (one drop, in four cuts of a song: loudness alone found one of them, 2026-12-29).
 * From there on the bass has to carry the sound: at least `shareDb` of all the energy.
 */
export const DROP_BASS_HZ = 120;
export const DROP_BASS = { minDb: 5, minAllDb: 2.5, shareDb: -4 } as const;

export interface SoundDrop {
  v: typeof DROP_V;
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

/** Two second-order low-pass filters in a row (pure): what's left is the kick and the bass. */
export function bassOnly(samples: Float32Array, sr: number = BEAT_SR, hz: number = DROP_BASS_HZ): Float32Array {
  const w = (2 * Math.PI * hz) / sr;
  let x: Float32Array = samples;
  for (const q of [0.541, 1.307]) {
    const alpha = Math.sin(w) / (2 * q);
    const a0 = 1 + alpha;
    const b = (1 - Math.cos(w)) / 2 / a0;
    const a1 = (-2 * Math.cos(w)) / a0;
    const a2 = (1 - alpha) / a0;
    const y = new Float32Array(x.length);
    let [x1, x2, y1, y2] = [0, 0, 0, 0];
    for (let i = 0; i < x.length; i++) {
      const v = b * (x[i]! + 2 * x1 + x2) - a1 * y1 - a2 * y2;
      [x2, x1, y2, y1] = [x1, x[i]!, y1, v];
      y[i] = v;
    }
    x = y;
  }
  return x;
}

const dB = (p: number) => 10 * Math.log10(p + 1e-10);

/**
 * The drop (pure). For every frame with a full window on both sides: the power after it over the power before it (dB),
 * of the whole sound and of its bass. Where the bass comes in and carries the sound (DROP_BASS), the biggest of those
 * steps wins. None? Then the largest step in loudness at or above DROP_MIN_DB. The cut is placed on the frame inside
 * ±half a window where that energy, smoothed, rises most. No step that big → t null. `stepDb` is the loudness step, or
 * the bass step when the bass made it a drop.
 */
export function detectDrop(samples: Float32Array, sr: number = BEAT_SR, opts: { windowS?: number; minDb?: number } = {}): SoundDrop {
  const frameS = DROP_FRAME_S;
  const all = energyFrames(samples, sr, frameS);
  const W = Math.max(2, Math.round((opts.windowS ?? DROP_WINDOW_S) / frameS));
  const none: SoundDrop = { v: DROP_V, t: null, stepDb: 0 };
  if (all.length < 2 * W + 1) return none;
  const means = (e: Float64Array) => {
    const pre = [0];
    for (const v of e) pre.push(pre[pre.length - 1]! + v);
    return (a: number, b: number) => (pre[b]! - pre[a]!) / Math.max(1, b - a);
  };
  const mAll = means(all);
  const mBass = means(energyFrames(bassOnly(samples, sr), sr, frameS));
  const step = (m: typeof mAll, i: number) => dB(m(i, i + W)) - dB(m(i - W, i));
  let loud = { at: -1, db: -Infinity };
  let bass = { at: -1, db: 0, sum: -Infinity };
  for (let i = W; i + W <= all.length; i++) {
    const a = step(mAll, i);
    if (a > loud.db + 1e-9) loud = { at: i, db: a };
    const b = step(mBass, i);
    if (a < DROP_BASS.minAllDb || b < DROP_BASS.minDb || dB(mBass(i, i + W)) - dB(mAll(i, i + W)) < DROP_BASS.shareDb) continue;
    if (a + b > bass.sum + 1e-9) bass = { at: i, db: b, sum: a + b };
  }
  const byBass = bass.at >= 0;
  if (!byBass && !(loud.db >= (opts.minDb ?? DROP_MIN_DB))) return none;
  const { at, db } = byBass ? bass : loud;
  // Sharpen: the biggest frame-to-frame rise of a 3-frame smoothed energy near the candidate.
  const m = byBass ? mBass : mAll;
  const sm = (i: number) => dB(m(Math.max(0, i - 1), Math.min(all.length, i + 2)));
  let cut = at;
  let rise = -Infinity;
  for (let i = Math.max(1, at - Math.floor(W / 2)); i <= Math.min(all.length - 1, at + Math.floor(W / 2)); i++) {
    const r = sm(i) - sm(i - 1);
    if (r > rise + 1e-9) {
      rise = r;
      cut = i;
    }
  }
  return { v: DROP_V, t: r3(cut * frameS), stepDb: Math.round(db * 10) / 10 };
}

/** A cached drop read back from jsonb (else null → measure). */
export function asSoundDrop(v: unknown): SoundDrop | null {
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  if (o.v !== DROP_V || typeof o.stepDb !== "number" || !(o.t === null || (typeof o.t === "number" && Number.isFinite(o.t) && o.t >= 0))) return null;
  return { v: DROP_V, t: o.t as number | null, stepDb: o.stepDb };
}

/** Decode with ffmpeg, then detect (the caller holds the ffmpeg gate). */
export async function analyzeSoundDrop(input: string, opts: { timeoutMs?: number } = {}): Promise<SoundDrop> {
  const pcm = pcmFromS16le(await decodePcm(input, BEAT_MAX_S, opts.timeoutMs ?? 120_000));
  return detectDrop(pcm, BEAT_SR);
}
