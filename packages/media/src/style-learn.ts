/**
 * Style from examples (F27): 1–5 finished videos the creator likes → measured numbers → a proposed EditStyle
 * (clamped to the bounds), shown with a diff; the creator accepts it and it's saved as style.<type>.
 *
 * Measured per example (two ffmpeg passes, under the caller's ffmpeg gate):
 *  - duration and hard cuts: the motion pass (motion.ts, 160 px / 10 fps) with `scdet` threshold 10 → shot lengths;
 *  - motion level: mean |ΔY| of the same pass, with the cut frames left out;
 *  - music vs voice: HEURISTIC. silencedetect on the voice band (300–3400 Hz): speech pauses every few seconds,
 *    a music bed hardly ever goes quiet. Good enough to choose clip-sound vs music volumes, nothing more.
 */
import { measureMotionDetailed } from "./motion.js";
import { runChecked } from "./exec.js";
import { FFMPEG_MISSING_MESSAGE, FixError } from "./fix.js";
import { parseSilenceSegments } from "./parse.js";
import { probe } from "./probe.js";
import { clampStyle, type EditStyle } from "./style.js";

export const SCDET_THRESHOLD = 10;
export const MAX_EXAMPLES = 5;

export interface AudioCharacter {
  kind: "music" | "voice" | "mixed" | "silent";
  /** 0..1: how speech-like the pauses are (heuristic). */
  speechRatio: number;
  /** Share of the voice band below −35 dB. */
  silentRatio: number;
  /** Pauses of 0.15–1.5 s per minute. */
  pausesPerMin: number;
  heuristic: true;
}

export interface ExampleMeasurement {
  durationS: number;
  /** Hard-cut times (s). */
  cuts: number[];
  /** Lengths of the pieces between cuts (incl. the first and last). */
  shotLengths: number[];
  /** Mean |ΔY| per 0.1 s (0..255), cut frames excluded. */
  motionMean: number;
  audio: AudioCharacter;
}

export interface StyleMeasurement {
  examples: number;
  durationS: { min: number; median: number; max: number };
  shotS: { p25: number; median: number; p75: number };
  shotsPerVideo: number;
  motionMean: number;
  audio: AudioCharacter;
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const quantile = (xs: number[], q: number) => {
  const s = [...xs].sort((a, b) => a - b);
  if (!s.length) return 0;
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo]! + (s[hi]! - s[lo]!) * (pos - lo);
};

/** Voice-band silence pass argv (pure). */
export function voiceBandArgs(input: string, maxS = 180): string[] {
  return ["-hide_banner", "-nostats", "-t", String(maxS), "-i", input, "-vn", "-sn", "-dn", "-af", "highpass=f=300,lowpass=f=3400,silencedetect=n=-35dB:d=0.15", "-f", "null", "-"];
}

/** Classifies the voice-band pauses (pure, heuristic). */
export function audioCharacter(silences: Array<{ start: number; end: number }>, durationS: number, hasAudio: boolean): AudioCharacter {
  if (!hasAudio || !(durationS > 0)) return { kind: "silent", speechRatio: 0, silentRatio: 1, pausesPerMin: 0, heuristic: true };
  const total = silences.reduce((s, x) => s + Math.max(0, Math.min(durationS, x.end) - x.start), 0);
  const silentRatio = Math.min(1, total / durationS);
  const pauses = silences.filter((x) => x.end - x.start >= 0.15 && x.end - x.start <= 1.5 && x.start > 0.05 && x.end < durationS - 0.05).length;
  const pausesPerMin = (pauses * 60) / durationS;
  const speechRatio = silentRatio > 0.85 ? 0 : Math.max(0, Math.min(1, (pausesPerMin - 4) / 16));
  const kind: AudioCharacter["kind"] =
    silentRatio > 0.85 ? "silent" : pausesPerMin >= 12 && silentRatio >= 0.08 ? "voice" : pausesPerMin <= 4 && silentRatio < 0.1 ? "music" : "mixed";
  return { kind, speechRatio: r2(speechRatio), silentRatio: r2(silentRatio), pausesPerMin: r2(pausesPerMin), heuristic: true };
}

/** Shot lengths from cut times (pure): every piece between 0, the cuts and the end. */
export function shotLengthsFromCuts(cuts: number[], durationS: number): number[] {
  const pts = [0, ...cuts.filter((c) => c > 0.05 && c < durationS - 0.05).sort((a, b) => a - b), durationS];
  const out: number[] = [];
  for (let i = 1; i < pts.length; i++) if (pts[i]! - pts[i - 1]! > 0.05) out.push(r2(pts[i]! - pts[i - 1]!));
  return out;
}

/** One example (the caller holds the ffmpeg gate). Throws FixError in plain words. */
export async function measureExample(input: string, opts: { timeoutMs?: number } = {}): Promise<ExampleMeasurement> {
  const p = await probe(input);
  const { profile, cuts } = await measureMotionDetailed(input, { scdetThreshold: SCDET_THRESHOLD, timeoutMs: opts.timeoutMs, maxS: 180 });
  const durationS = p.durationS > 0 ? Math.min(p.durationS, 180) : profile.durationS;
  const cutIdx = new Set(cuts.map((c) => Math.round(c * profile.fps)));
  const moving = profile.motion.filter((_, i) => !cutIdx.has(i));
  const motionMean = moving.length ? moving.reduce((a, b) => a + b, 0) / moving.length : 0;
  let silences: Array<{ start: number; end: number }> = [];
  if (p.hasAudio) {
    const r = await runChecked("ffmpeg", voiceBandArgs(input), { timeoutMs: opts.timeoutMs ?? 5 * 60_000 });
    if (r.missing) throw new FixError(FFMPEG_MISSING_MESSAGE, "ffmpeg-missing");
    if (r.timedOut) throw new FixError("Reading the example's sound took too long and was stopped.", "timeout");
    silences = parseSilenceSegments(r.stderr, durationS);
  }
  return { durationS: r2(durationS), cuts, shotLengths: shotLengthsFromCuts(cuts, durationS), motionMean: r2(motionMean), audio: audioCharacter(silences, durationS, p.hasAudio) };
}

/** Pools 1–5 examples (pure). The audio kind is the most common one (ties → mixed). */
export function summarizeExamples(ms: readonly ExampleMeasurement[]): StyleMeasurement {
  if (!ms.length) throw new Error("summarizeExamples: no examples");
  const durs = ms.map((m) => m.durationS);
  const shots = ms.flatMap((m) => m.shotLengths);
  const kinds = new Map<AudioCharacter["kind"], number>();
  for (const m of ms) kinds.set(m.audio.kind, (kinds.get(m.audio.kind) ?? 0) + 1);
  const top = [...kinds.entries()].sort((a, b) => b[1] - a[1]);
  const kind = top.length > 1 && top[0]![1] === top[1]![1] ? "mixed" : top[0]![0];
  const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
  return {
    examples: ms.length,
    durationS: { min: r2(Math.min(...durs)), median: r2(quantile(durs, 0.5)), max: r2(Math.max(...durs)) },
    shotS: { p25: r2(quantile(shots, 0.25)), median: r2(quantile(shots, 0.5)), p75: r2(quantile(shots, 0.75)) },
    shotsPerVideo: r2(mean(ms.map((m) => m.shotLengths.length))),
    motionMean: r2(mean(ms.map((m) => m.motionMean))),
    audio: {
      kind,
      speechRatio: r2(mean(ms.map((m) => m.audio.speechRatio))),
      silentRatio: r2(mean(ms.map((m) => m.audio.silentRatio))),
      pausesPerMin: r2(mean(ms.map((m) => m.audio.pausesPerMin))),
      heuristic: true,
    },
  };
}

/** Mean |ΔY| at or above this reads as "action" (reps), below as "steady" (poses). */
export const ACTION_MOTION_MIN = 3;

/**
 * The measured numbers mapped onto the current style (pure, clamped): length around the examples' durations, shot
 * range = the middle half of their shots, cut on the beat when it's music with quick cuts, action vs steady from
 * the motion level, clips per edit from shots per video, clip sound vs music from the audio heuristic. Speed, hook
 * text and framing are kept.
 */
export function proposeStyle(current: EditStyle, m: StyleMeasurement): EditStyle {
  const one = m.examples === 1;
  const lengthS: [number, number] = one ? [m.durationS.median * 0.8, m.durationS.median * 1.2] : [m.durationS.min * 0.9, m.durationS.max * 1.1];
  const single = m.shotsPerVideo <= 1.01;
  const shotS: [number, number] = single ? [Math.min(6, m.durationS.median) * 0.5, Math.min(6, m.durationS.median)] : [m.shotS.p25, Math.max(m.shotS.p75, m.shotS.p25 + 0.2)];
  const a = m.audio.kind;
  const keepSound = current.music.mode === "library" ? current.music.soundId : null;
  const music: EditStyle["music"] =
    a === "music" ? { mode: "library", soundId: keepSound, volume: 0.8 } : a === "mixed" ? { mode: "library", soundId: keepSound, volume: 0.4 } : a === "voice" ? { mode: "none" } : current.music;
  return clampStyle({
    ...current,
    lengthS,
    shotS,
    beatSync: a === "music" && m.shotS.median <= 2.5 && !single,
    pick: m.motionMean >= ACTION_MOTION_MIN ? "action" : "steady",
    maxClips: Math.round(Math.max(1, Math.min(12, m.shotsPerVideo))),
    originalVolume: a === "voice" ? 1 : a === "music" ? 0.15 : a === "mixed" ? 0.5 : 0,
    music,
  });
}
