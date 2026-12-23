// How the bench reads a clip. Short clips are downloaded; a long recording is read straight from storage, only the
// parts that are needed, so an hour of podcast costs minutes instead of a 10 GB download. Every cut that needs its
// picture changed (HDR, light, which side of a wide frame) is made once as a small piece and reused.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, renameSync } from "node:fs";
import { join } from "node:path";
import { curl } from "./api.js";
import type { Hide, HideBox } from "../../packages/media/src/index.js";
import { lightFilter, peakOf } from "./light.js";

/** Bigger than this is read from storage instead of downloaded. */
export const DOWNLOAD_MAX_BYTES = 1_000_000_000;
/** Longer than this is looked at and cut by seeking instead of reading it from the start. */
export const LONG_S = 150;

export interface Source {
  input: string;
  /** ffmpeg options that go before -i. */
  pre: string[];
  remote: boolean;
}
export interface SourceInfo {
  durationS: number;
  /** As it's shown (rotation applied). */
  width: number;
  height: number;
  hasAudio: boolean;
  /** Filmed in HDR (iPhone default): needs converting, or it comes out grey and flat. */
  hdr: boolean;
  fullRange: boolean;
}

export const localSource = (file: string): Source => ({ input: file, pre: [], remote: false });
export function remoteSource(url: string, env: Record<string, string | undefined> = process.env, exists: (p: string) => boolean = existsSync): Source {
  const pre = ["-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "10"];
  if (url.startsWith("https://")) {
    const ca = [env.SSL_CERT_FILE, env.CURL_CA_BUNDLE, "/etc/ssl/certs/ca-certificates.crt"].find((p) => p && exists(p));
    if (!ca) throw new Error("No certificate file found, so the link can't be read safely.");
    const proxy = env.HTTPS_PROXY ?? env.https_proxy;
    pre.push("-tls_verify", "1", "-ca_file", ca, ...(proxy ? ["-http_proxy", proxy] : []));
  }
  return { input: url, pre, remote: true };
}

/** Size of the file behind a link, from a one-byte read. */
export async function remoteSize(url: string): Promise<number> {
  const r = await curl([`url = "${url.replace(/["\\]/g, "\\$&")}"`, `range = "0-0"`, `output = "/dev/null"`, `dump-header = "-"`, "fail", "max-time = 60"]);
  const total = /^content-range:\s*bytes\s+\d+-\d+\/(\d+)/im.exec(r.out)?.[1];
  if (r.code !== 0 || !total) throw new Error(`The clip's file didn't answer (curl ${r.code}).`);
  return Number(total);
}

/** Runs a program without blocking; links never reach an error message. `stderr`: ffmpeg's measurements come out there. */
export function sh(cmd: string, args: string[], o: { stderr?: boolean } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let err = "";
    if (o.stderr) p.stderr.on("data", (b: Buffer) => out.push(b));
    else p.stdout.on("data", (b: Buffer) => out.push(b));
    p.stderr.on("data", (b) => (err = (err + b).slice(-4000)));
    p.on("error", reject);
    p.on("close", (code) => {
      if (code === 0) return resolve(Buffer.concat(out).toString("utf8"));
      reject(new Error(`${cmd}: ${(err.trim().split("\n").pop() || "failed").replace(/https?:\/\/\S+/g, "<link>")}`));
    });
  });
}
const FF = ["-hide_banner", "-nostdin", "-loglevel", "error", "-y"];

export async function sourceInfo(s: Source): Promise<SourceInfo> {
  const out = await sh("ffprobe", ["-v", "error", ...s.pre, "-show_entries", "format=duration:stream=codec_type,width,height,color_transfer,color_range:stream_side_data=rotation", "-of", "json", s.input]);
  return parseInfo(JSON.parse(out));
}
export function parseInfo(j: any): SourceInfo {
  const v = (j.streams ?? []).find((x: any) => x.codec_type === "video");
  if (!v) throw new Error("This clip has no picture.");
  const rot = Math.abs(Number((v.side_data_list ?? []).find((x: any) => x.rotation != null)?.rotation ?? 0));
  const turned = rot % 180 === 90;
  return {
    durationS: Number(j.format?.duration ?? 0),
    width: turned ? v.height : v.width,
    height: turned ? v.width : v.height,
    hasAudio: (j.streams ?? []).some((x: any) => x.codec_type === "audio"),
    hdr: v.color_transfer === "arib-std-b67" || v.color_transfer === "smpte2084",
    fullRange: v.color_range === "pc",
  };
}

/** Runs jobs a few at a time, results in order. */
export async function pool<T, R>(items: T[], n: number, f: (x: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    for (let i = next++; i < items.length; i = next++) out[i] = await f(items[i]!, i);
  })); // prettier-ignore
  return out;
}

/** The clip's brightest white, 0..1. Long clips: 24 frames spread over the whole recording. */
export async function measurePeak(s: Source, info: SourceInfo): Promise<number> {
  const vf = "scale=360:-2,signalstats,metadata=print:key=lavfi.signalstats.YMAX:file=-";
  const read = (args: string[], filter: string) => sh("ffmpeg", [...FF, ...args, ...s.pre, "-i", s.input, "-an", "-vf", filter, "-f", "null", "-"]);
  const outs =
    s.remote || info.durationS > LONG_S
      ? await pool(Array.from({ length: 24 }, (_, i) => ((i + 0.5) / 24) * info.durationS), 4, (t) => sh("ffmpeg", [...FF, ...s.pre, "-ss", t.toFixed(2), "-i", s.input, "-an", "-frames:v", "1", "-vf", vf, "-f", "null", "-"]))
      : [await read([], `fps=1,${vf}`)];
  const max = Math.max(0, ...outs.flatMap((o) => [...o.matchAll(/YMAX=(\d+)/g)].map((m) => Number(m[1]))));
  return peakOf(max, info.fullRange);
}

/** How often each luma value (0 to 255) comes up in these parts, two frames a second, after `filter`. */
export async function lumaHistogram(s: Source, parts: ReadonlyArray<{ inS: number; outS: number }>, filter: string | null): Promise<Float64Array> {
  const hist = new Float64Array(256);
  for (const p of parts) {
    const vf = ["fps=2", filter, "scale=180:-2:flags=area", "format=yuv420p", "extractplanes=y"].filter(Boolean).join(",");
    const r = spawnSync("ffmpeg", [...FF, ...s.pre, "-ss", p.inS.toFixed(3), "-t", (p.outS - p.inS).toFixed(3), "-i", s.input, "-an", "-vf", vf, "-f", "rawvideo", "-pix_fmt", "gray", "-"], { maxBuffer: 256 * 1024 ** 2 });
    if (r.status !== 0) throw new Error("The light of a clip couldn't be measured.");
    for (const v of r.stdout as Buffer) hist[v]!++;
  }
  return hist;
}

/** HDR (HLG or PQ) to a normal picture. Reference white stays white; only what was brighter is rolled off. */
export const HDR_FILTER = "zscale=t=linear:npl=203,format=gbrpf32le,zscale=p=bt709,tonemap=mobius:param=0.7:desat=0:peak=5,zscale=t=bt709:m=bt709:r=tv,format=yuv420p";

/**
 * Which 9:16 part of a wide picture is kept: `focus` = where the speaker is, 0 (left edge) to 1 (right edge).
 * Null for a picture that isn't wider than 9:16 or when the middle is fine (the renderer already keeps the middle).
 */
export function cropFilter(w: number, h: number, focus: number | null | undefined): string | null {
  if (focus == null || w * 16 <= h * 9 + 16) return null;
  const cw = Math.floor((h * 9) / 16 / 2) * 2;
  const x = Math.round(Math.min(w - cw, Math.max(0, w * Math.min(1, Math.max(0, focus)) - cw / 2)));
  return `crop=${cw}:${Math.floor(h / 2) * 2}:${x}:0`;
}

/**
 * Hides what the plan names. Boxes are shares of the picture the edit shows (after `focus`), the zoom comes last, so a box
 * stays where it was read off. They don't move: only for a camera that stands still.
 */
export function hideFilter(w: number, h: number, hide: Hide | null | undefined): string | null {
  if (!hide) return null;
  const even = (n: number) => Math.round(n / 2) * 2;
  const box = ([x, y, bw, bh]: HideBox) => {
    const X = even(x * w);
    const Y = even(y * h);
    return { X, Y, W: Math.max(4, Math.min(w - X, even(bw * w))), H: Math.max(4, Math.min(h - Y, even(bh * h))) };
  };
  const f: string[] = [];
  for (const b of (hide.paint ?? []).map(box)) {
    // It needs a line of picture on every side to fill in from.
    const x = Math.max(1, b.X);
    const y = Math.max(1, b.Y);
    f.push(`delogo=x=${x}:y=${y}:w=${Math.min(b.X + b.W, w - 1) - x}:h=${Math.min(b.Y + b.H, h - 1) - y}`);
  }
  (hide.blur ?? []).map(box).forEach((b, i) => f.push(`split[ha${i}][hb${i}];[hb${i}]crop=${b.W}:${b.H}:${b.X}:${b.Y},gblur=sigma=${Math.max(24, Math.round(Math.min(b.W, b.H) / 4))}:steps=3[hc${i}];[ha${i}][hc${i}]overlay=${b.X}:${b.Y}`));
  if (hide.zoom) {
    const [x, y, size] = hide.zoom;
    f.push(`crop=${even(size * w)}:${even(size * h)}:${even(x * w)}:${even(y * h)}`);
  }
  return f.length ? f.join(",") : null;
}

/** Everything done to a cut's picture before the edit is built, or null when the clip is fine as it is. */
export function pictureFilter(info: SourceInfo, o: { peak: number; gamma?: number; focus?: number | null; look?: string | null; hide?: Hide | null }): string | null {
  const crop = cropFilter(info.width, info.height, o.focus);
  const [w, h] = (crop ? crop.slice(5).split(":").map(Number) : [info.width, info.height]) as [number, number];
  const f = [crop, info.hdr ? HDR_FILTER : null, hideFilter(w, h, o.hide), lightFilter(info.hdr ? 1 : o.peak, o.gamma), o.look].filter(Boolean);
  return f.length ? f.join(",") : null;
}

/** One cut as a small file starting at 0 (a little longer than needed, so its end is never short). Reused when unchanged. */
export async function cutPiece(s: Source, info: SourceInfo, o: { id: string; inS: number; outS: number; filter: string | null; dir: string }): Promise<string> {
  const key = createHash("sha256").update(JSON.stringify([o.id, o.inS, o.outS, o.filter])).digest("hex").slice(0, 16); // prettier-ignore
  const out = join(o.dir, `${o.id.slice(0, 8)}-${key}.mkv`);
  if (existsSync(out)) return out;
  const part = `${out}.${process.pid}.part.mkv`;
  const len = Math.min(info.durationS - o.inS, o.outS - o.inS + 0.25);
  await sh("ffmpeg", [...FF, ...s.pre, "-ss", o.inS.toFixed(3), "-t", len.toFixed(3), "-i", s.input, "-map", "0:v:0", "-map", "0:a:0?", ...(o.filter ? ["-vf", o.filter] : []), "-c:v", "libx264", "-preset", "veryfast", "-crf", "14", "-pix_fmt", "yuv420p", "-c:a", "pcm_s16le", "-ar", "48000", "-map_metadata", "-1", part]);
  renameSync(part, out);
  return out;
}

export const sceneTimes = (from: number, to: number, every: number): number[] => {
  const out: number[] = [];
  for (let t = from; t < to - 0.01 && out.length < 30; t += every) out.push(Math.round(t * 100) / 100);
  return out;
};
