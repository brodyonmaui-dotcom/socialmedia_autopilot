/**
 * Silence and scene cuts of one kept take (F33 talking template and day-breakdown overlay mode). One silencedetect
 * pass over the whole audio (dead air at the head and tail is trimmed to ≤ 0.3 s), and the motion pass with `scdet`
 * for a finished log's internal cuts. Cached by the auto-edit job in media_analysis.summary.silence / .scenes per
 * file. The caller holds the ffmpeg gate.
 */
import { runChecked } from "./exec.js";
import { FFMPEG_MISSING_MESSAGE, FixError } from "./fix.js";
import { measureMotionDetailed, type MotionProfile } from "./motion.js";
import { parseSilenceSegments } from "./parse.js";
import { probe } from "./probe.js";
import { SCDET_THRESHOLD } from "./style-learn.js";

export const SILENCE_DB = -40;
export const SILENCE_MIN_S = 0.3;

export interface SilenceMap {
  v: 1;
  key: string;
  durationS: number;
  silences: Array<{ start: number; end: number }>;
}
export interface SceneMap {
  v: 1;
  key: string;
  cuts: number[];
}

/** silencedetect argv over the full band (pure). */
export function silenceArgs(input: string, maxS = 600): string[] {
  return ["-hide_banner", "-nostats", "-t", String(maxS), "-i", input, "-vn", "-sn", "-dn", "-af", `silencedetect=n=${SILENCE_DB}dB:d=${SILENCE_MIN_S}`, "-f", "null", "-"];
}

const r2 = (n: number) => Math.round(n * 100) / 100;

/**
 * The take's silent stretches (seconds). A clip without audio is one long silence. `maxS` = read only this much
 * (default 600). Throws when ffmpeg fails: "couldn't listen" must never read (or be cached) as "no pauses".
 */
export async function measureSilences(input: string, opts: { timeoutMs?: number; maxS?: number } = {}): Promise<{ durationS: number; silences: Array<{ start: number; end: number }> }> {
  const p = await probe(input);
  if (!p.hasAudio) return { durationS: p.durationS, silences: [{ start: 0, end: p.durationS }] };
  const r = await runChecked("ffmpeg", silenceArgs(input, opts.maxS), { timeoutMs: opts.timeoutMs ?? 5 * 60_000 });
  if (r.missing) throw new FixError(FFMPEG_MISSING_MESSAGE, "ffmpeg-missing");
  if (r.timedOut) throw new FixError("Reading the take's sound took too long and was stopped.", "timeout");
  if (r.code !== 0) throw new FixError("The take's sound couldn't be read.");
  return { durationS: p.durationS, silences: parseSilenceSegments(r.stderr, p.durationS).map((s) => ({ start: r2(s.start), end: r2(s.end) })) };
}

/** The take's hard cuts (scdet) and its motion profile, in one pass. */
export async function measureScenes(input: string, opts: { timeoutMs?: number } = {}): Promise<{ cuts: number[]; profile: MotionProfile }> {
  const { profile, cuts } = await measureMotionDetailed(input, { scdetThreshold: SCDET_THRESHOLD, timeoutMs: opts.timeoutMs, maxS: 600 });
  return { cuts: [...new Set(cuts.map(r2))].sort((a, b) => a - b), profile };
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
export function asSilenceMap(v: unknown, key?: string | null): SilenceMap | null {
  if (!isObj(v) || v.v !== 1 || typeof v.key !== "string" || typeof v.durationS !== "number" || !Array.isArray(v.silences)) return null;
  if (key != null && v.key !== key) return null;
  const silences = v.silences.filter((s): s is { start: number; end: number } => isObj(s) && typeof s.start === "number" && typeof s.end === "number");
  return { v: 1, key: v.key, durationS: v.durationS, silences };
}
export function asSceneMap(v: unknown, key?: string | null): SceneMap | null {
  if (!isObj(v) || v.v !== 1 || typeof v.key !== "string" || !Array.isArray(v.cuts) || !v.cuts.every((c) => typeof c === "number" && Number.isFinite(c))) return null;
  if (key != null && v.key !== key) return null;
  return { v: 1, key: v.key, cuts: v.cuts as number[] };
}
