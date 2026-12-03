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

/** Grabs the frames (each one a fast input seek). Frames ffmpeg couldn't write are skipped; none at all throws. */
export async function grabVisionFrames(input: string, durationS: number, dir: string, opts: { count?: number; timeoutMs?: number } = {}): Promise<VisionFrameImage[]> {
  const out: VisionFrameImage[] = [];
  for (const [k, t] of visionFrameTimes(durationS, opts.count ?? VISION_FRAME_COUNT).entries()) {
    const p = join(dir, `vision-${k}.jpg`);
    rmSync(p, { force: true });
    const r = await runChecked("ffmpeg", visionFrameArgs(input, p, t), { timeoutMs: opts.timeoutMs ?? 60_000 });
    if (r.missing) throw new FixError(FFMPEG_MISSING_MESSAGE, "ffmpeg-missing");
    if (r.code === 0 && existsSync(p) && statSync(p).size > 0) out.push({ t, jpeg: readFileSync(p) });
    rmSync(p, { force: true });
  }
  if (!out.length) throw new FixError("The clip's frames couldn't be read.");
  return out;
}
