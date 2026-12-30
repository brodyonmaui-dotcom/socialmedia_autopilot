/**
 * Beat grid of a sound (F27), plain TypeScript (no native library): ffmpeg only decodes the sound to s16le mono
 * 22050 Hz. Onset strength = spectral flux of log-magnitude spectra (1024-sample Hann frames, 512 hop). Tempo =
 * the one in 70–180 BPM that both the onsets and the song's own repeats agree on (a bar comes back after a whole number
 * of beats), refined to 0.02 BPM together with the grid phase (the comb that hits the most onset energy). The onsets
 * alone took dotted rhythms for the beat: one slowed song read 127 in the verse and 84 in the chorus (2026-12-29). The
 * grid is cached in sounds.beats / sounds.bpm (migration 0020) by the auto-edit job.
 */
import { execFile } from "node:child_process";
import { FFMPEG_MISSING_MESSAGE, FixError } from "./fix.js";

export const BEAT_SR = 22050;
export const BEAT_WIN = 1024;
export const BEAT_HOP = 512;
export const BPM_RANGE = { min: 70, max: 180 } as const;
/** Only the first 3 minutes are analysed (an edit is at most 60 s; the grid is extended to the sound's end). */
export const BEAT_MAX_S = 180;

/** Goes up when the finder changes what it finds: grids kept by an older one are then measured again. */
export const BEAT_GRID_V = 2;
/** Bands of the onset spectrum in which the repeats are looked for, and the longest stretch between two of them. */
const REPEAT_BANDS = 24;
const REPEAT_MAX_S = 16.5;
/** A repeat is a peak against what's around it (± this many seconds): soft music is like itself a moment later at any lag. */
const REPEAT_AROUND_S = 0.5;
/** The repeats count twice the onsets. Tuned on 22 cuts of six songs whose tempo is known. */
const REPEAT_WEIGHT = 2;

export interface BeatGrid {
  v: typeof BEAT_GRID_V;
  bpm: number;
  /** Beat times in the sound, seconds (ms precision), from the first beat to the analysed end. */
  beats: number[];
  /** 0..1: how much stronger the onsets on the grid are than the average (0 = no beat found). */
  confidence: number;
}

// ---------- FFT (radix-2, in place) ----------

function fftInPlace(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j]!, re[i]!];
      [im[i], im[j]] = [im[j]!, im[i]!];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k;
        const b = a + len / 2;
        const tr = re[b]! * cr - im[b]! * ci;
        const ti = re[b]! * ci + im[b]! * cr;
        re[b] = re[a]! - tr;
        im[b] = im[a]! - ti;
        re[a] = re[a]! + tr;
        im[a] = im[a]! + ti;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
}

/** s16le bytes → samples in −1..1. */
export function pcmFromS16le(buf: Uint8Array): Float32Array {
  const n = Math.floor(buf.length / 2);
  const view = new DataView(buf.buffer, buf.byteOffset, n * 2);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = view.getInt16(i * 2, true) / 32768;
  return out;
}

export interface Onsets {
  env: Float32Array;
  /** Rising energy per frame in REPEAT_BANDS bands, frame after frame. */
  bands: Float32Array;
}

/**
 * Onset strength per hop frame (pure): positive spectral flux of log(1 + 1000·|X|), then a local mean (±0.25 s)
 * is subtracted and the result half-wave rectified. Frame i covers samples [i·hop, i·hop + win).
 */
export function onsets(samples: Float32Array, win: number = BEAT_WIN, hop: number = BEAT_HOP, sr: number = BEAT_SR): Onsets {
  const frames = samples.length >= win ? Math.floor((samples.length - win) / hop) + 1 : 0;
  const env = new Float32Array(frames);
  const bands = new Float32Array(frames * REPEAT_BANDS);
  if (frames === 0) return { env, bands };
  const hann = new Float64Array(win);
  for (let i = 0; i < win; i++) hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / win);
  const bins = win / 2 + 1;
  const bandOf = Array.from({ length: bins }, (_, k) => Math.min(REPEAT_BANDS - 1, Math.floor((REPEAT_BANDS * Math.log(k + 1)) / Math.log(bins + 1))));
  let prev = new Float64Array(bins);
  let cur = new Float64Array(bins);
  const re = new Float64Array(win);
  const im = new Float64Array(win);
  for (let f = 0; f < frames; f++) {
    const o = f * hop;
    for (let i = 0; i < win; i++) {
      re[i] = samples[o + i]! * hann[i]!;
      im[i] = 0;
    }
    fftInPlace(re, im);
    let flux = 0;
    for (let k = 0; k < bins; k++) {
      cur[k] = Math.log1p(1000 * Math.hypot(re[k]!, im[k]!));
      if (f > 0) {
        const d = cur[k]! - prev[k]!;
        if (d > 0) {
          flux += d;
          bands[f * REPEAT_BANDS + bandOf[k]!]! += d;
        }
      }
    }
    env[f] = flux;
    [prev, cur] = [cur, prev];
  }
  // Local mean removal (adaptive threshold), then half-wave rectify.
  const half = Math.max(1, Math.round((0.25 * sr) / hop));
  const out = new Float32Array(frames);
  let sum = 0;
  let lo = 0;
  let hi = -1;
  for (let i = 0; i < frames; i++) {
    const a = Math.max(0, i - half);
    const b = Math.min(frames - 1, i + half);
    while (hi < b) sum += env[++hi]!;
    while (lo < a) sum -= env[lo++]!;
    const mean = sum / (hi - lo + 1);
    out[i] = Math.max(0, env[i]! - mean);
  }
  return { env: out, bands };
}

/** The onset strength alone (see `onsets`). */
export function onsetEnvelope(samples: Float32Array, win: number = BEAT_WIN, hop: number = BEAT_HOP, sr: number = BEAT_SR): Float32Array {
  return onsets(samples, win, hop, sr).env;
}

/**
 * How alike the song is to itself `lag` frames later, for every lag up to REPEAT_MAX_S (pure): the mean product of the
 * band onsets, each band against its own average, so a loud band doesn't drown the others (a loud hit does count more),
 * less its average around that lag.
 */
export function repeatCurve(bands: Float32Array, framesPerS: number): Float64Array {
  const B = REPEAT_BANDS;
  const n = Math.floor(bands.length / B);
  const mean = new Float64Array(B);
  for (let i = 0; i < n * B; i++) mean[i % B]! += bands[i]! / n;
  const x = new Float32Array(n * B);
  for (let f = 0; f < n; f++) {
    let avg = 0;
    for (let b = 0; b < B; b++) avg += x[f * B + b] = Math.max(0, bands[f * B + b]! / (mean[b]! + 1e-9) - 1);
    avg /= B;
    for (let b = 0; b < B; b++) x[f * B + b]! -= avg;
  }
  const lags = Math.max(1, Math.min(Math.floor(REPEAT_MAX_S * framesPerS), Math.floor(n * 0.6)));
  const out = new Float64Array(lags);
  for (let lag = 1; lag < lags; lag++) {
    let s = 0;
    for (let i = 0, j = lag * B; j < n * B; i++, j++) s += x[i]! * x[j]!;
    out[lag] = s / (n - lag);
  }
  const half = Math.round(REPEAT_AROUND_S * framesPerS);
  const pre = new Float64Array(lags + 1);
  for (let i = 0; i < lags; i++) pre[i + 1] = pre[i]! + out[i]!;
  return out.map((v, lag) => {
    if (!lag) return 0;
    const lo = Math.max(1, lag - half);
    const hi = Math.min(lags, lag + half + 1);
    return v - (pre[hi]! - pre[lo]!) / (hi - lo);
  });
}

/**
 * How well a beat of `period` frames fits the song's repeats (pure): the mean over all its multiples, and over every
 * fourth (a bar). A dotted rhythm repeats too, but every other multiple of it falls between the beats.
 */
function repeatScore(curve: Float64Array, period: number): { beats: number; bars: number } {
  let beats = 0;
  let bars = 0;
  let n = 0;
  for (let k = 1; ; k++) {
    const lag = Math.round(k * period);
    if (lag + 1 >= curve.length) break;
    const v = Math.max(curve[lag - 1]!, curve[lag]!, curve[lag + 1]!);
    beats += v;
    if (k % 4 === 0) bars += v;
    n = k;
  }
  return { beats: beats / Math.max(1, n), bars: bars / Math.max(1, Math.floor(n / 4)) };
}

/** Linear interpolation of the envelope at a fractional frame (0 outside). */
const at = (env: Float32Array, x: number): number => {
  if (x < 0 || x > env.length - 1) return 0;
  const i = Math.floor(x);
  const t = x - i;
  return i + 1 < env.length ? env[i]! * (1 - t) + env[i + 1]! * t : env[i]!;
};

/** Mean envelope value on the comb {phase + k·period} (pure). */
function combScore(env: Float32Array, period: number, phase: number): number {
  let s = 0;
  let n = 0;
  for (let x = phase; x <= env.length - 1; x += period) {
    s += at(env, x);
    n++;
  }
  return n ? s / n : 0;
}

/** Best phase for a period, searched in quarter frames (pure). */
function bestPhase(env: Float32Array, period: number): { phase: number; score: number } {
  let best = { phase: 0, score: -1 };
  for (let ph = 0; ph < period; ph += 0.25) {
    const s = combScore(env, period, ph);
    if (s > best.score) best = { phase: ph, score: s };
  }
  return best;
}

/**
 * The flux of a click peaks a little after the click enters the frame: frame i's onset time is taken as
 * (i·hop + ONSET_LAG)/sr. Calibrated on synthetic click tracks (beats.test.ts): within a few ms at 70–180 BPM.
 */
export const ONSET_LAG_SAMPLES = 576;

/** Tempo + grid from an onset envelope (pure). `bands`: also weigh the song's repeats. `durationS` extends the grid to the sound's end. */
export function gridFromEnvelope(env: Float32Array, o: { hop?: number; sr?: number; durationS?: number; bands?: Float32Array } = {}): BeatGrid {
  const hop = o.hop ?? BEAT_HOP;
  const sr = o.sr ?? BEAT_SR;
  const fr = sr / hop; // frames per second
  const none: BeatGrid = { v: BEAT_GRID_V, bpm: 0, beats: [], confidence: 0 };
  const mean = env.reduce((a, b) => a + b, 0) / Math.max(1, env.length);
  if (env.length < fr * 4 || !(mean > 0)) return none;

  // 1. Autocorrelation over the 70–180 BPM lags (biased sum: the faster of two equal octaves wins) plus the repeats, mild prior at 120.
  const lagMin = Math.floor((60 * fr) / BPM_RANGE.max);
  const lagMax = Math.ceil((60 * fr) / BPM_RANGE.min);
  const z = env.map((v) => v - mean);
  const acs: number[] = [];
  for (let lag = lagMin - 1; lag <= lagMax + 1; lag++) {
    let s = 0;
    for (let i = 0; i + lag < z.length; i++) s += z[i]! * z[i + lag]!;
    acs.push(s);
  }
  const acMax = Math.max(...acs);
  if (!(acMax > 0)) return none;
  // A quarter BPM at a time: many beats on, a rounded beat length would miss the repeat.
  const curve = o.bands ? repeatCurve(o.bands, fr) : null;
  const cands: Array<{ bpm: number; ac: number; beats: number; bars: number }> = [];
  for (let bpm = BPM_RANGE.min; bpm <= BPM_RANGE.max; bpm += 0.25) {
    const period = (60 * fr) / bpm;
    const x = period - (lagMin - 1);
    const i = Math.floor(x);
    cands.push({ bpm, ac: (acs[i]! * (1 - x + i) + acs[i + 1]! * (x - i)) / acMax, ...(curve ? repeatScore(curve, period) : { beats: 0, bars: 0 }) });
  }
  const top = (k: "beats" | "bars") => Math.max(1e-9, ...cands.map((c) => c[k]));
  const beatsMax = top("beats");
  const barsMax = top("bars");
  let coarse: number = BPM_RANGE.min;
  let bestFit = -Infinity;
  for (const c of cands) {
    const fit = (c.ac + (REPEAT_WEIGHT * (c.beats / beatsMax + c.bars / barsMax)) / 2) * Math.exp(-0.5 * (Math.log2(c.bpm / 120) / 1.4) ** 2);
    if (fit > bestFit) {
      bestFit = fit;
      coarse = c.bpm;
    }
  }

  // 2. Refine tempo and phase together: the comb with the most onset energy, ±1 BPM around it (further off, a comb that drifts can win).
  let best = { bpm: coarse, phase: 0, score: -1 };
  for (let bpm = Math.max(BPM_RANGE.min, coarse - 1); bpm <= Math.min(BPM_RANGE.max, coarse + 1) + 1e-9; bpm += 0.02) {
    const p = bestPhase(env, (60 * fr) / bpm);
    if (p.score > best.score + 1e-12) best = { bpm, phase: p.phase, score: p.score };
  }
  const period = (60 * fr) / best.bpm;
  const confidence = Math.max(0, Math.min(1, 1 - mean / Math.max(best.score, 1e-9)));

  // 3. The grid, from the first beat to the end (the analysed part, or the sound's full length).
  const endS = o.durationS ?? (env.length * hop + BEAT_WIN) / sr;
  const beats: number[] = [];
  const lagS = ONSET_LAG_SAMPLES / sr;
  const periodS = period / fr;
  for (let t = best.phase / fr + lagS - Math.floor((best.phase / fr + lagS) / periodS) * periodS; t <= endS + 1e-9; t += periodS) {
    beats.push(Math.round(t * 1000) / 1000);
  }
  return { v: BEAT_GRID_V, bpm: Math.round(best.bpm * 100) / 100, beats, confidence: Math.round(confidence * 1000) / 1000 };
}

/** Beats of raw samples (pure). */
export function detectBeats(samples: Float32Array, sr: number = BEAT_SR, durationS?: number): BeatGrid {
  const { env, bands } = onsets(samples, BEAT_WIN, BEAT_HOP, sr);
  return gridFromEnvelope(env, { sr, durationS, bands });
}

/** A cached grid read back from jsonb (else null → recompute). */
export function asBeatGrid(v: unknown): BeatGrid | null {
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  if (o.v !== BEAT_GRID_V || typeof o.bpm !== "number" || !Array.isArray(o.beats) || typeof o.confidence !== "number") return null;
  if (!o.beats.every((b) => typeof b === "number" && Number.isFinite(b))) return null;
  return { v: BEAT_GRID_V, bpm: o.bpm, beats: o.beats as number[], confidence: o.confidence };
}

/** ffmpeg argv: the first `maxS` seconds as s16le mono 22050 on stdout (pure). */
export function beatDecodeArgs(input: string, maxS: number = BEAT_MAX_S): string[] {
  return ["-hide_banner", "-nostats", "-v", "error", "-t", String(maxS), "-i", input, "-vn", "-sn", "-dn", "-ac", "1", "-ar", String(BEAT_SR), "-f", "s16le", "-"];
}

/** The first `maxS` seconds of a sound as s16le mono 22050 bytes (the caller holds the ffmpeg gate). Also F33 drop.ts. */
export function decodePcm(input: string, maxS: number, timeoutMs: number): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    execFile(
      "ffmpeg",
      beatDecodeArgs(input, maxS),
      { encoding: "buffer", maxBuffer: Math.ceil(maxS * BEAT_SR * 2 * 1.1) + 1024, timeout: timeoutMs, killSignal: "SIGKILL" },
      (err, stdout) => {
        const e = err as (NodeJS.ErrnoException & { killed?: boolean }) | null;
        if (e?.code === "ENOENT") return reject(new FixError(FFMPEG_MISSING_MESSAGE, "ffmpeg-missing"));
        if (e?.killed) return reject(new FixError("Reading the sound took too long and was stopped.", "timeout"));
        if (e) return reject(new FixError("The sound couldn't be read."));
        resolve(stdout);
      },
    );
  });
}

/** Decode with ffmpeg, then detect (the caller holds the ffmpeg gate). `durationS` = the sound's full length. */
export async function analyzeSoundBeats(input: string, opts: { durationS?: number | null; timeoutMs?: number } = {}): Promise<BeatGrid> {
  const pcm = pcmFromS16le(await decodePcm(input, BEAT_MAX_S, opts.timeoutMs ?? 120_000));
  return detectBeats(pcm, BEAT_SR, opts.durationS && opts.durationS > 0 ? opts.durationS : pcm.length / BEAT_SR);
}
