import { FixError, planFix, runEncodeOnly } from "./fix.js";
import { probe } from "./probe.js";

/**
 * Upload strip: the touch-up engine's strip-only plan (stream copy, ALL metadata and chapters dropped) in ONE ffmpeg
 * pass; if the codecs can't be copied into mp4, re-encode once. One ffprobe of the raw file (for the capture time
 * and the stream layout); the caller probes the clean file once to verify no location/device tag survived.
 * Returns the camera's capture time (a date, not a place) and the source duration for the post-remux length check.
 */
export async function stripRemux(input: string, out: string, opts: { timeoutMs?: number } = {}): Promise<{ capturedAt: string | null; durationS: number }> {
  const p = await probe(input);
  const plan = planFix({ probe: p, blackSegments: [], frozenSegments: [], warnings: [], issues: [] }, []);
  try {
    await runEncodeOnly(input, out, plan, opts);
  } catch (err) {
    if (!(err instanceof FixError) || err.code !== "ffmpeg-failed") throw err;
    await runEncodeOnly(input, out, { ...plan, reencodeVideo: true }, opts);
  }
  return { capturedAt: p.capturedAt ?? null, durationS: p.durationS };
}
