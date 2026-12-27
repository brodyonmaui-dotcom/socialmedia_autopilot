/**
 * Which colours a video that was made smaller on the phone really holds. An iPhone's browser calls whatever its video
 * chip writes ordinary colour, also when the pictures are the camera's HDR ones, untouched: taken at its word they'd
 * come out grey and flat in every edit. So the app sends a few untouched pictures of the original along, in a second
 * video track (SAMPLE_TRACK). Here they're laid next to the copy's: the same numbers = the copy holds the original's
 * colours, and gets the original's label. The strip (remux.ts) keeps one video track, so the samples go no further.
 */
import { execFile } from "node:child_process";
import { SAMPLE_TRACK } from "@autopilot/core";
import { runChecked } from "./exec.js";
import type { VideoTrack } from "./probe.js";

/** ffmpeg's names. */
export interface ColorLabel {
  primaries: string;
  transfer: string;
  matrix: string;
}
export interface TrueColors {
  /** The label the copy should carry; null = what it says is right. */
  label: ColorLabel | null;
  /** What the file says itself. */
  said: string;
  /** How far the copy's numbers are from the original's (0 to 255), and from what the original looks like as ordinary colour; null = not known. */
  same: number | null;
  converted: number | null;
  /** How many pictures were compared; 0 = there were samples, but nothing could be read. */
  pictures: number;
}

const HLG = "arib-std-b67";
const HDR = new Set([HLG, "smpte2084"]);
/** The samples of one video: a handful of pictures. More than this is some other second track. */
const MAX_SAMPLES = 6;
const SIDE = 24;
/** Bytes: three planes of 16-bit numbers. */
const PICTURE = SIDE * SIDE * 6;
const TIMEOUT_MS = 60_000;
/** Untouched pictures are 0.3 to 1.8 off, encoded again and half the size; really converted ones 4 and more. */
export const SAME_COLORS = 2.5;

type Rgb = readonly [number, number, number];
export interface Fields {
  y: number[];
  cb: number[];
  cr: number[];
}

/** 16-bit 4:4:4 planes in video range, as ffmpeg is asked to write them → 0..1 light and -0.5..0.5 colour. */
export function fieldsOf(raw: Buffer): Fields {
  const n = raw.length / 6;
  const plane = (p: number, zero: number, span: number) => Array.from({ length: n }, (_, i) => (raw.readUInt16LE((p * n + i) * 2) - zero) / span);
  return { y: plane(0, 16 * 256, 219 * 256), cb: plane(1, 128 * 256, 224 * 256), cr: plane(2, 128 * 256, 224 * 256) };
}

const clip = (x: number) => Math.min(1, Math.max(0, x));
const MATRIX: Record<string, readonly [number, number]> = { bt2020nc: [0.2627, 0.0593], bt709: [0.2126, 0.0722] };
/** The red, green and blue the numbers stand for, still written the way they were (HLG stays HLG). */
export function rgbOf(f: Fields, matrix: "bt2020nc" | "bt709"): Rgb[] {
  const [kr, kb] = MATRIX[matrix]!;
  return f.y.map((y, i) => {
    const r = y + 2 * (1 - kr) * f.cr[i]!;
    const b = y + 2 * (1 - kb) * f.cb[i]!;
    return [clip(r), clip((y - kr * r - kb * b) / (1 - kr - kb)), clip(b)];
  });
}

/** HLG numbers as light. */
const lightOf = (e: number) => (e <= 0.5 ? (e * e) / 3 : (Math.exp((e - 0.55991073) / 0.17883277) + 0.28466892) / 12);
/** An HLG picture the way an ordinary screen shows it (reference white = white; no more than roughly how a phone does it). */
export const asOrdinary = (px: readonly Rgb[]): Rgb[] =>
  px.map((p) => {
    const [r, g, b] = p.map((x) => lightOf(x) ** 1.2 * (1000 / 203)) as [number, number, number];
    const show = (l: number) => clip(l) ** (1 / 2.4);
    return [show(1.6605 * r - 0.5876 * g - 0.0728 * b), show(-0.1246 * r + 1.1329 * g - 0.0083 * b), show(-0.0182 * r - 0.1006 * g + 1.1187 * b)];
  });

/** The mean difference, 0 to 255. */
export const apart = (a: readonly Rgb[], b: readonly Rgb[]): number => (a.reduce((s, p, i) => s + Math.abs(p[0] - b[i]![0]) + Math.abs(p[1] - b[i]![1]) + Math.abs(p[2] - b[i]![2]), 0) / (a.length * 3)) * 255;

/** The middle one, so a single moment with a fast swing in it doesn't decide. */
const middle = (v: number[]) => [...v].sort((a, b) => a - b)[Math.floor((v.length - 1) / 2)]!;
const r2 = (n: number) => Math.round(n * 100) / 100;

/** The same moment of both: one picture of the original, and the copy's at that time with its neighbours (it may be a frame off). */
interface Moment {
  original: Fields;
  copy: readonly Fields[];
}
/** The decision itself (pure). `original` = what the original says about itself, `said` = what the copy does. */
export function judgeColors(moments: readonly Moment[], original: { primaries: string; transfer: string }, said: string): TrueColors {
  const seen = moments.filter((m) => m.copy.length);
  if (!seen.length) return { label: null, said, same: null, converted: null, pictures: 0 };
  const off = (matrix: "bt2020nc" | "bt709", look: (px: Rgb[]) => Rgb[]) =>
    middle(
      seen.map((m) => {
        const film = look(rgbOf(m.original, "bt2020nc"));
        return Math.min(...m.copy.map((c) => apart(rgbOf(c, matrix), film)));
      }),
    );
  // The red, green and blue can be untouched and still be written with the ordinary matrix.
  const own = off("bt2020nc", (px) => px);
  const other = off("bt709", (px) => px);
  const same = Math.min(own, other);
  const converted = original.transfer === HLG ? off("bt709", asOrdinary) : null;
  const untouched = same <= SAME_COLORS && same < (converted ?? Infinity);
  return { label: untouched ? { ...original, matrix: other < own ? "bt709" : "bt2020nc" } : null, said, same: r2(same), converted: converted === null ? null : r2(converted), pictures: seen.length };
}

/** The next pictures of one track from a moment on, as a small grid of plain numbers; none = it can't be read. */
const pictures = (file: string, track: number, fromS: number, count: number): Promise<Fields[]> =>
  new Promise((resolve) => {
    const vf = `scale=${SIDE}:${SIDE}:flags=area:out_range=tv,format=yuv444p16le`;
    const args = ["-v", "error", "-nostdin", "-ss", fromS.toFixed(4), "-i", file, "-map", `0:v:${track}`, "-fps_mode", "passthrough", "-frames:v", String(count), "-vf", vf, "-f", "rawvideo", "pipe:1"];
    execFile("ffmpeg", args, { encoding: "buffer", timeout: TIMEOUT_MS, killSignal: "SIGKILL" }, (err, out) => {
      const n = err ? 0 : Math.floor(out.length / PICTURE);
      resolve(Array.from({ length: n }, (_, i) => fieldsOf(out.subarray(i * PICTURE, (i + 1) * PICTURE))));
    });
  });

/** `tracks` = its video tracks (probeWithTracks). null = no samples among them (any other video): it's taken at its word, and nothing is run. */
export async function trueColors(file: string, tracks: readonly VideoTrack[]): Promise<TrueColors | null> {
  const at = tracks.findIndex((t, i) => i > 0 && t.tags?.language === SAMPLE_TRACK && Number(t.nb_frames) <= MAX_SAMPLES);
  const copy = tracks[0];
  const samples = tracks[at];
  if (!copy || !samples || !HDR.has(samples.color_transfer ?? "")) return null;

  const listed = await runChecked("ffprobe", ["-v", "error", "-select_streams", String(samples.index), "-show_entries", "packet=pts_time", "-of", "json", file], { timeoutMs: TIMEOUT_MS });
  const { packets = [] }: { packets?: Array<{ pts_time: string }> } = listed.code === 0 ? JSON.parse(listed.stdout) : {};
  const times = packets.map((p) => Number(p.pts_time)).filter((t) => Number.isFinite(t));
  const originals = await pictures(file, at, 0, times.length);
  const [num = 30, den = 1] = String(copy.avg_frame_rate ?? "30/1").split("/").map(Number);
  const step = num > 0 && den > 0 ? den / num : 1 / 30;
  const moments: Moment[] = [];
  for (const [i, original] of originals.entries()) moments.push({ original, copy: await pictures(file, 0, Math.max(0, times[i]! - 2 * step + 0.002), 3) });
  return judgeColors(moments, { primaries: samples.color_primaries ?? "bt2020", transfer: samples.color_transfer! }, `${copy.color_primaries ?? "?"}/${copy.color_transfer ?? "?"}`);
}
