/**
 * Vision frames (F31): six 360 px JPEGs of a clip for the Haiku labeller. The input is the clip's library file, which
 * ingest already stripped of every metadata tag; the frames themselves are bare JFIFs (vision.ts visionFrameArgs).
 * The caller holds the ffmpeg gate (withFfmpeg) while this runs.
 */
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { runChecked } from "./exec.js";
import { FFMPEG_MISSING_MESSAGE, FixError } from "./fix.js";
import { VISION_FRAME_COUNT, visionFrameArgs, visionFrameTimes } from "./vision.js";

export interface VisionFrameImage {
  t: number;
  /** JPEG bytes. */
  jpeg: Buffer;
}

/**
 * Grabs the frames (each one a fast input seek). Frames ffmpeg couldn't write are skipped; none at all throws.
 * That error is "timeout" when a run was killed (this machine was too slow: worth another try), else "ffmpeg-failed".
 * `times` (F33: an overlay's segment middles, an example's cut frames) replaces the evenly spaced six.
 */
export async function grabVisionFrames(input: string, durationS: number, dir: string, opts: { count?: number; timeoutMs?: number; times?: readonly number[] } = {}): Promise<VisionFrameImage[]> {
  const out: VisionFrameImage[] = [];
  const times = opts.times?.length ? opts.times.filter((t) => t >= 0 && t < durationS).slice(0, 24) : visionFrameTimes(durationS, opts.count ?? VISION_FRAME_COUNT);
  let killed = false;
  for (const [k, t] of times.entries()) {
    const p = join(dir, `vision-${k}.jpg`);
    rmSync(p, { force: true });
    const r = await runChecked("ffmpeg", visionFrameArgs(input, p, t), { timeoutMs: opts.timeoutMs ?? 60_000 });
    if (r.missing) throw new FixError(FFMPEG_MISSING_MESSAGE, "ffmpeg-missing");
    if (r.code === null) killed = true;
    if (r.code === 0 && existsSync(p) && statSync(p).size > 0) out.push({ t, jpeg: readFileSync(p) });
    rmSync(p, { force: true });
  }
  if (!out.length && killed) throw new FixError("Reading the clip's frames took too long and was stopped.", "timeout");
  if (!out.length) throw new FixError("The clip's frames couldn't be read.");
  return out;
}
