import { FixError, planFix, runEncodeOnly, type FixPlan } from "./fix.js";
import { probeWithTracks } from "./probe.js";
import { trueColors, type TrueColors } from "./true-colors.js";

/**
 * Upload strip: the touch-up engine's strip-only plan (stream copy, ALL metadata and chapters dropped) in ONE ffmpeg
 * pass; if the codecs can't be copied into mp4, re-encode once. One ffprobe of the raw file (for the capture time
 * and the stream layout); the caller probes the clean file once to verify no location/device tag survived.
 * A video made smaller on the phone gets its true colour label here (`colors` = what was found).
 * Returns the camera's capture time (a date, not a place) and the source duration for the post-remux length check.
 */
export async function stripRemux(input: string, out: string, opts: { timeoutMs?: number } = {}): Promise<{ capturedAt: string | null; durationS: number; colors: TrueColors | null }> {
  const { probe: p, videoTracks } = await probeWithTracks(input);
  const found = await trueColors(input, videoTracks).catch(() => null);
  const plain = planFix({ probe: p, blackSegments: [], frozenSegments: [], warnings: [], issues: [] }, []);
  const tries: FixPlan[] = [...(found?.label ? [{ ...plain, label: { ...found.label, codec: p.videoCodec ?? "" } }] : []), plain, { ...plain, reencodeVideo: true }];
  let colors = found;
  for (const [i, plan] of tries.entries()) {
    try {
      await runEncodeOnly(input, out, plan, opts);
      if (found && !plan.label) colors = { ...found, label: null };
      break;
    } catch (err) {
      if (!(err instanceof FixError) || err.code !== "ffmpeg-failed" || i === tries.length - 1) throw err;
    }
  }
  return { capturedAt: p.capturedAt ?? null, durationS: p.durationS, colors };
}
