import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runChecked } from "./exec.js";
import { makePoster, posterAtSeconds, posterOutputArgs } from "./poster.js";
import { probe } from "./probe.js";

/**
 * F26 A: the ffmpeg side of the video fingerprint (the hashing and matching are pure, in packages/core
 * video-fingerprint.ts). 8 frames at 10/20/.../80% of the clip, each scaled to 9×8 and converted to 8-bit grey,
 * read raw from stdout: nothing is written to disk and no metadata is read or kept. One ffmpeg at a time.
 */
export const FINGERPRINT_FRACTIONS = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8] as const;
const FRAME_BYTES = 9 * 8;
const FRAME_TIMEOUT_MS = 30_000;
const COMBINED_TIMEOUT_MS = 180_000;

/** ffmpeg args for one 9×8 grey frame at `atS` on stdout (pure). Fast input seek, video only, area scaling. */
export function fingerprintFrameArgs(input: string, atS: number): string[] {
  const at = Number.isFinite(atS) && atS > 0 ? String(Math.round(atS * 1000) / 1000) : "0";
  return ["-v", "error", "-nostdin", "-ss", at, "-i", input, "-map", "0:v:0", "-an", "-sn", "-dn", "-frames:v", "1", "-vf", "scale=9:8:flags=area,format=gray", "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1"];
}

/** `-ss` argument text: ms-rounded seconds, "0" for anything not positive/finite. */
const atText = (atS: number) => (Number.isFinite(atS) && atS > 0 ? String(Math.round(atS * 1000) / 1000) : "0");

/**
 * ONE ffmpeg process for the poster AND the 8 fingerprint frames (pure args). Input 0 = the poster seek, inputs
 * 1..8 = the fingerprint seeks, all fast input seeks into the same file, so every frame is the one the one-process-
 * per-frame path reads (same seek, same filter chain, same raw format); each frame goes to its own tiny raw file.
 */
export function posterAndFingerprintArgs(input: string, posterOut: string | null, rawOuts: string[], durationS: number): string[] {
  const args = ["-v", "error", "-nostdin", "-y"];
  if (posterOut) args.push("-ss", atText(posterAtSeconds(durationS)), "-i", input);
  for (const f of FINGERPRINT_FRACTIONS) args.push("-ss", atText(durationS * f), "-i", input);
  let idx = 0;
  if (posterOut) {
    args.push("-map", "0:v:0", ...posterOutputArgs(posterOut));
    idx = 1;
  }
  for (const [i, out] of rawOuts.entries()) {
    args.push("-map", `${idx + i}:v:0`, "-an", "-sn", "-dn", "-frames:v", "1", "-vf", "scale=9:8:flags=area,format=gray", "-f", "rawvideo", "-pix_fmt", "gray", out);
  }
  return args;
}

/**
 * Poster (when `posterOut` is given) + the 8 fingerprint frames in ONE ffmpeg process instead of nine. Same result
 * shape and values as `grabFingerprintFrames` (+ `makePoster`); if the combined process fails for any reason it falls
 * back to those one-process-per-output functions, so a clip that worked before still works. Never throws; `posterOk`
 * says whether the poster file exists afterwards.
 */
export async function grabPosterAndFingerprintFrames(
  input: string,
  opts: { posterOut?: string | null; durationS?: number | null; timeoutMs?: number } = {},
): Promise<{ durationS: number | null; frames: Array<Uint8Array | null>; posterOk: boolean }> {
  const posterOut = opts.posterOut ?? null;
  let durationS = opts.durationS != null && Number.isFinite(opts.durationS) && opts.durationS > 0 ? opts.durationS : null;
  if (durationS == null) {
    try {
      const d = (await probe(input)).durationS;
      durationS = Number.isFinite(d) && d > 0 ? d : null;
    } catch {
      durationS = null;
    }
  }
  const nulls = FINGERPRINT_FRACTIONS.map(() => null as Uint8Array | null);
  const poster = async (): Promise<boolean> => {
    if (!posterOut) return false;
    try {
      await makePoster(input, posterOut, { durationS: durationS ?? 0 });
      return true;
    } catch {
      return false;
    }
  };
  const fallback = async () => {
    const g = await grabFingerprintFrames(input, { durationS, timeoutMs: opts.timeoutMs });
    return { durationS: g.durationS, frames: g.frames, posterOk: await poster() };
  };
  if (durationS == null) return { durationS, frames: nulls, posterOk: await poster() };

  const dir = mkdtempSync(join(tmpdir(), "autopilot-fpf-"));
  try {
    const rawOuts = FINGERPRINT_FRACTIONS.map((_, i) => join(dir, `f${i}.raw`));
    if (posterOut) rmSync(posterOut, { force: true });
    const r = await runChecked("ffmpeg", posterAndFingerprintArgs(input, posterOut, rawOuts, durationS), { timeoutMs: opts.timeoutMs ?? COMBINED_TIMEOUT_MS });
    if (r.code !== 0) return await fallback();
    const frames = rawOuts.map((p) => {
      try {
        const buf = readFileSync(p);
        return buf.length < FRAME_BYTES ? null : new Uint8Array(buf.subarray(0, FRAME_BYTES));
      } catch {
        return null;
      }
    });
    if (frames.every((f) => f === null)) return await fallback();
    const posterOk = !!posterOut && existsSync(posterOut) && statSync(posterOut).size > 0;
    if (posterOut && !posterOk) rmSync(posterOut, { force: true });
    return { durationS, frames, posterOk };
  } finally {
    rmSync(dir, { recursive: true, force: true }); // this call's own temp dir (tiny raw frames, no metadata)
  }
}

function grabFrame(input: string, atS: number, timeoutMs: number): Promise<Uint8Array | null> {
  return new Promise((resolve) => {
    execFile("ffmpeg", fingerprintFrameArgs(input, atS), { encoding: "buffer", maxBuffer: 1024 * 1024, timeout: timeoutMs, killSignal: "SIGKILL" }, (err, stdout) => {
      const buf = stdout as unknown as Buffer;
      if (err || !buf || buf.length < FRAME_BYTES) return resolve(null);
      resolve(new Uint8Array(buf.subarray(0, FRAME_BYTES)));
    });
  });
}

/**
 * The 8 grey frames (72 bytes each, null = not read) and the duration used to place them. The duration is probed
 * when not given. Never throws: an unreadable file gives all nulls (the caller stores no fingerprint). Stops early
 * when the first two frames both fail (not a video ffmpeg can read), so a bad file costs two ffmpeg runs, not eight.
 */
export async function grabFingerprintFrames(input: string, opts: { durationS?: number | null; timeoutMs?: number } = {}): Promise<{ durationS: number | null; frames: Array<Uint8Array | null> }> {
  let durationS = opts.durationS != null && Number.isFinite(opts.durationS) && opts.durationS > 0 ? opts.durationS : null;
  if (durationS == null) {
    try {
      const d = (await probe(input)).durationS;
      durationS = Number.isFinite(d) && d > 0 ? d : null;
    } catch {
      durationS = null;
    }
  }
  const frames: Array<Uint8Array | null> = FINGERPRINT_FRACTIONS.map(() => null);
  if (durationS == null) return { durationS, frames };
  for (const [i, f] of FINGERPRINT_FRACTIONS.entries()) {
    frames[i] = await grabFrame(input, durationS * f, opts.timeoutMs ?? FRAME_TIMEOUT_MS);
    if (i === 1 && !frames[0] && !frames[1]) break;
  }
  return { durationS, frames };
}
