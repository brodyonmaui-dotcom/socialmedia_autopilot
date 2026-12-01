/**
 * Motion profile (F27): ONE ffmpeg pass per clip at 160 px wide and 10 fps, video only. `signalstats` gives per
 * frame YAVG (mean luma, 0..255) and YDIF (mean |ΔY| against the previous sampled frame, the same number a
 * `tblend=all_mode=difference` frame's YAVG would give, one filter fewer). Optionally `scdet` (style-learn: hard cuts).
 * The result is cached in media_analysis.summary.motion by the auto-edit job; callers run it under the ffmpeg gate.
 * Pure parts (args, parse, validate) are exported for tests.
 */
import { runChecked } from "./exec.js";
import { FFMPEG_MISSING_MESSAGE, FixError } from "./fix.js";

export interface MotionProfile {
  v: 1;
  /** Samples per second (10). */
  fps: number;
  /** Per sample: mean absolute luma change vs the previous sample (0..255). motion[0] copies motion[1]. */
  motion: number[];
  /** Per sample: mean luma (0..255). */
  luma: number[];
  durationS: number;
}

export const MOTION_FPS = 10;
export const MOTION_WIDTH = 160;
/** A 10-minute clip at 10 fps is 6000 samples; anything longer is analysed for its first 10 minutes only. */
export const MOTION_MAX_S = 600;
export const MOTION_TIMEOUT_MS = 10 * 60_000;

/** The ffmpeg argv (pure). `scdetThreshold` adds scene-cut detection (lavfi.scd.time on cut frames). */
export function motionArgs(input: string, opts: { fps?: number; width?: number; scdetThreshold?: number; maxS?: number } = {}): string[] {
  const fps = opts.fps ?? MOTION_FPS;
  const width = opts.width ?? MOTION_WIDTH;
  // format=yuv420p forces 8-bit, so 10-bit HDR phone footage reports on the same 0..255 scale.
  const vf = [`fps=${fps}`, `scale=${width}:-2:flags=fast_bilinear`, "format=yuv420p", "signalstats"];
  if (opts.scdetThreshold != null) vf.push(`scdet=threshold=${opts.scdetThreshold}`);
  vf.push("metadata=mode=print:file=-");
  return ["-hide_banner", "-nostats", "-v", "error", "-t", String(opts.maxS ?? MOTION_MAX_S), "-i", input, "-an", "-sn", "-dn", "-vf", vf.join(","), "-f", "null", "-"];
}

const r2 = (n: number) => Math.round(n * 100) / 100;

export interface MotionParse {
  pts: number[];
  motion: number[];
  luma: number[];
  /** Scene cut times (only with scdet). */
  cuts: number[];
}

/** Parses `metadata=mode=print` output: "frame:N pts:… pts_time:T" then key=value lines. Pure. */
export function parseMotionOutput(stdout: string): MotionParse {
  const out: MotionParse = { pts: [], motion: [], luma: [], cuts: [] };
  let cur: { t: number; ydif: number | null; yavg: number | null } | null = null;
  const flush = () => {
    if (!cur || cur.yavg == null) return;
    out.pts.push(r2(cur.t));
    out.luma.push(r2(cur.yavg));
    out.motion.push(r2(cur.ydif ?? 0));
  };
  for (const line of stdout.split("\n")) {
    const fm = line.match(/^frame:\s*\d+\s+pts:\s*\S+\s+pts_time:\s*([-\d.e+]+)/);
    if (fm) {
      flush();
      cur = { t: Number(fm[1]), ydif: null, yavg: null };
      continue;
    }
    if (!cur) continue;
    const kv = line.match(/^lavfi\.(signalstats\.YDIF|signalstats\.YAVG|scd\.time)=([-\d.e+]+)/);
    if (!kv) continue;
    const v = Number(kv[2]);
    if (!Number.isFinite(v)) continue;
    if (kv[1] === "signalstats.YDIF") cur.ydif = v;
    else if (kv[1] === "signalstats.YAVG") cur.yavg = v;
    else out.cuts.push(r2(v));
  }
  flush();
  return out;
}

/** The profile from a parse (pure): the first sample has no "previous" frame, so it copies the second. */
export function profileFromParse(p: Pick<MotionParse, "pts" | "motion" | "luma">, fps: number = MOTION_FPS): MotionProfile {
  const motion = [...p.motion];
  if (motion.length > 1) motion[0] = motion[1]!;
  const last = p.pts.length ? p.pts[p.pts.length - 1]! : 0;
  return { v: 1, fps, motion, luma: [...p.luma], durationS: p.pts.length ? r2(last + 1 / fps) : 0 };
}

/** A cached profile read back from jsonb (anything else = null, so it's recomputed). */
export function asMotionProfile(v: unknown): MotionProfile | null {
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  if (o.v !== 1 || typeof o.fps !== "number" || !(o.fps > 0) || typeof o.durationS !== "number") return null;
  if (!Array.isArray(o.motion) || !Array.isArray(o.luma) || o.motion.length !== o.luma.length || o.motion.length === 0) return null;
  if (!o.motion.every((n) => typeof n === "number" && Number.isFinite(n)) || !o.luma.every((n) => typeof n === "number" && Number.isFinite(n))) return null;
  return { v: 1, fps: o.fps, motion: o.motion as number[], luma: o.luma as number[], durationS: o.durationS };
}

/** Runs the pass (time-boxed). Throws FixError in plain words. The caller holds the ffmpeg gate. */
export async function measureMotionDetailed(input: string, opts: { scdetThreshold?: number; timeoutMs?: number; maxS?: number } = {}): Promise<{ profile: MotionProfile; cuts: number[] }> {
  const r = await runChecked("ffmpeg", motionArgs(input, opts), { timeoutMs: opts.timeoutMs ?? MOTION_TIMEOUT_MS });
  if (r.missing) throw new FixError(FFMPEG_MISSING_MESSAGE, "ffmpeg-missing");
  if (r.timedOut) throw new FixError("Reading the clip's movement took too long and was stopped.", "timeout");
  const parsed = parseMotionOutput(r.stdout);
  if (r.code !== 0 || parsed.pts.length < 2) throw new FixError("The clip's video couldn't be read.");
  return { profile: profileFromParse(parsed), cuts: parsed.cuts };
}

export async function measureMotion(input: string, opts: { timeoutMs?: number } = {}): Promise<MotionProfile> {
  return (await measureMotionDetailed(input, opts)).profile;
}
