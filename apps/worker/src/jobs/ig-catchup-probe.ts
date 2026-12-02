// F28 probe gate: `./infra/probe.sh ig-media`. READ-ONLY: lists the first reels, downloads ONE media_url to a temp file,
// prints its resolution / bitrate / duration (ffprobe) and the corner luma stats used for the watermark check, then
// deletes the file. Writes nothing to the database or R2; never prints the download link or a token.
// The creator looks at the result and only then sets settings.ig_catchup_probe_ok = true (docs/runbooks/catchup.md).
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { downloadMediaUrl, listOwnReels, type FetchLike, type OwnReel } from "@autopilot/adapters";
import { probe, runChecked, withFfmpeg } from "@autopilot/media";

export interface CornerStat {
  corner: "TL" | "TR" | "BL" | "BR";
  /** Mean of the per-frame average luma (0-255). */
  avg: number;
  /** Standard deviation of the per-frame average luma over time: a fixed overlay barely moves. */
  sd: number;
  /** Mean of the per-frame maximum luma: white text / a logo sits near 235+. */
  max: number;
  frames: number;
}

export interface IgMediaProbeDeps {
  instagram: { accessToken: string; igUserId: string; graphVersion?: string } | null;
  fetch?: FetchLike;
  download?: (url: string, toPath: string) => Promise<{ bytes: number } | unknown>;
  probeFile?: (path: string) => Promise<{ width: number; height: number; durationS: number; bitRate?: number; videoCodec?: string; audioCodec?: string }>;
  cornerStats?: (path: string, durationS: number) => Promise<CornerStat[]>;
  tmpDir?: () => string;
  now?: () => Date;
}

/** Bright and still: the corner's average luma hardly changes over the clip and it carries near-white pixels. */
export function looksLikeOverlay(c: CornerStat): boolean {
  return c.frames >= 3 && c.sd < 2.5 && c.max >= 200;
}

/** `metadata=print` output → per-frame YAVG / YMAX. */
export function parseSignalStats(text: string): Array<{ yavg: number; ymax: number }> {
  const out: Array<{ yavg: number; ymax: number }> = [];
  let cur: { yavg?: number; ymax?: number } = {};
  for (const line of text.split(/\r?\n/)) {
    if (/^frame:\d+/.test(line)) {
      if (cur.yavg != null && cur.ymax != null) out.push({ yavg: cur.yavg, ymax: cur.ymax });
      cur = {};
      continue;
    }
    const m = /lavfi\.signalstats\.(YAVG|YMAX)=([\d.]+)/.exec(line);
    if (m) cur[m[1] === "YAVG" ? "yavg" : "ymax"] = Number(m[2]);
  }
  if (cur.yavg != null && cur.ymax != null) out.push({ yavg: cur.yavg, ymax: cur.ymax });
  return out;
}

export function summarizeCorner(corner: CornerStat["corner"], frames: Array<{ yavg: number; ymax: number }>): CornerStat {
  const n = frames.length;
  if (!n) return { corner, avg: 0, sd: 0, max: 0, frames: 0 };
  const avg = frames.reduce((s, f) => s + f.yavg, 0) / n;
  const sd = Math.sqrt(frames.reduce((s, f) => s + (f.yavg - avg) ** 2, 0) / n);
  const max = frames.reduce((s, f) => s + f.ymax, 0) / n;
  const r = (x: number) => Math.round(x * 10) / 10;
  return { corner, avg: r(avg), sd: r(sd), max: r(max), frames: n };
}

/**
 * ONE ffmpeg pass (under the ffmpeg gate): 1 frame per second, scaled to 360 wide, four corner crops (a quarter of
 * the width, an eighth of the height: where Instagram's logo + username watermark sits) through signalstats.
 */
export async function ffmpegCornerStats(path: string, _durationS: number): Promise<CornerStat[]> {
  const dir = mkdtempSync(join(tmpdir(), "autopilot-igprobe-stats-"));
  try {
    const corners = [
      ["TL", "0", "0"],
      ["TR", "iw*3/4", "0"],
      ["BL", "0", "ih*7/8"],
      ["BR", "iw*3/4", "ih*7/8"],
    ] as const;
    const files = corners.map((_, i) => join(dir, `c${i}.txt`));
    const graph = [
      "[0:v]fps=1,scale=360:-2,split=4[s0][s1][s2][s3]",
      ...corners.map(([, x, y], i) => `[s${i}]crop=iw/4:ih/8:${x}:${y},signalstats,metadata=mode=print:file=${files[i]}[o${i}]`),
    ].join(";");
    const args = ["-hide_banner", "-v", "error", "-nostdin", "-i", path, "-filter_complex", graph];
    for (let i = 0; i < corners.length; i++) args.push("-map", `[o${i}]`, "-f", "null", "-");
    const r = await withFfmpeg("background", () => runChecked("ffmpeg", args, { timeoutMs: 120_000 }));
    if (r.missing) throw new Error("ffmpeg is not installed here");
    return corners.map(([c], i) => {
      let text = "";
      try {
        text = readFileSync(files[i]!, "utf8");
      } catch {
        text = "";
      }
      return summarizeCorner(c, parseSignalStats(text));
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const yesNo = (b: boolean | null) => (b == null ? "?" : b ? "yes" : "no");

/** Runs the probe; returns the lines to print and whether every step passed. Never throws for an API answer. */
export async function runIgMediaProbe(d: IgMediaProbeDeps): Promise<{ ok: boolean; lines: string[] }> {
  const lines: string[] = [];
  const results: boolean[] = [];
  const step = (ok: boolean, name: string, note: string) => {
    results.push(ok);
    lines.push(`${ok ? "PASS" : "FAIL"} ig-media.${name} — ${note}`);
  };
  const done = () => {
    const failed = results.filter((x) => !x).length;
    lines.push(`ig-media: ${results.length - failed}/${results.length} ok · read-only · nothing written to the database or storage · the temp file is deleted`);
    return { ok: failed === 0, lines };
  };
  if (!d.instagram) {
    step(false, "config", "META_ACCESS_TOKEN and IG_USER_ID are not set");
    return done();
  }
  const fetchImpl: FetchLike = d.fetch ?? ((u, i) => fetch(u, i));
  const now = d.now?.() ?? new Date();

  // 1. The first page: the first 5 reels and what Instagram says about each.
  const first = await listOwnReels({ ...d.instagram, fetch: fetchImpl, since: new Date(0), maxRequests: 2 });
  const listedOk = first.reels.length > 0 || (!first.stoppedBy && !first.error);
  step(listedOk && first.stoppedBy !== "error" && first.stoppedBy !== "rate-limit", "list", first.error ? `${first.reels.length} reels read, then ${first.stoppedBy}: ${first.error}` : `${first.reels.length} reels on the first page${first.audioField ? "" : " · media_audio_type NOT accepted (audio type unknown: treated as music)"}`);
  for (const r of first.reels.slice(0, 5)) {
    lines.push(`  reel ${r.id} · ${r.productType ?? "?"} · audio ${r.audioType ?? "?"} · shared_to_feed ${yesNo(r.sharedToFeed)} · file ${r.hasFile ? "yes" : "no"}`);
  }
  const withFile = first.reels.filter((r) => r.hasFile).length;
  lines.push(`  of ${first.reels.length}: ${withFile} with a file (${first.reels.filter((r) => r.audioType === "ORIGINAL_SOUND" && r.hasFile).length} original sound), ${first.reels.length - withFile} without (licensed audio or flagged)`);

  // 2. Trial reels: how many reels Instagram lists for the last 30 days (compare with what you posted, trials included).
  const month = await listOwnReels({ ...d.instagram, fetch: fetchImpl, since: new Date(now.getTime() - 30 * 86_400_000), maxRequests: 4 });
  step(!month.stoppedBy, "recent", `${month.reels.length} reels listed for the last 30 days: if you posted more (trial reels count), trial reels are missing from the list`);

  // 3. ONE download (original sound first), ffprobe, corner luma, delete.
  const pick: OwnReel | undefined = first.reels.find((r) => r.hasFile && r.audioType === "ORIGINAL_SOUND") ?? first.reels.find((r) => r.hasFile);
  if (!pick?.mediaUrl) {
    step(false, "download", "no reel on the first page has a file to download");
    for (const r of first.reels) r.mediaUrl = null;
    return done();
  }
  const tmp = (d.tmpDir ?? (() => mkdtempSync(join(tmpdir(), "autopilot-igprobe-"))))();
  const file = join(tmp, "probe.mp4");
  try {
    try {
      const got = (await (d.download ?? ((u: string, t: string) => downloadMediaUrl(u, t, { fetch: fetchImpl })))(pick.mediaUrl, file)) as { bytes?: number } | undefined;
      step(true, "download", `reel ${pick.id} (${pick.audioType ?? "audio type unknown"}): ${Math.max(1, Math.round((got?.bytes ?? 0) / 1_000_000))} MB to a temp file`);
    } catch (err) {
      step(false, "download", `reel ${pick.id}: ${(err as Error)?.message ?? "error"}`);
      return done();
    }
    let durationS = 0;
    try {
      const p = await (d.probeFile ?? probe)(file);
      durationS = p.durationS;
      const mbps = p.bitRate ? `${(p.bitRate / 1_000_000).toFixed(1)} Mbps` : "bitrate ?";
      step(true, "ffprobe", `${p.width}x${p.height} · ${mbps} · ${p.durationS.toFixed(1)} s${p.videoCodec ? ` · ${p.videoCodec}` : ""}${p.audioCodec ? `/${p.audioCodec}` : ""} (compare with your Edits export)`);
    } catch (err) {
      step(false, "ffprobe", `${(err as Error)?.name ?? "error"}: not a readable video`);
      return done();
    }
    try {
      const stats = await (d.cornerStats ?? ffmpegCornerStats)(file, durationS);
      const flagged = stats.filter(looksLikeOverlay).map((s) => s.corner);
      step(true, "watermark", `corner luma avg/sd/max: ${stats.map((s) => `${s.corner} ${s.avg}/${s.sd}/${s.max}`).join(" · ")} → ${flagged.length ? `a still, bright corner (${flagged.join(", ")}): possible watermark, look at the clip before setting the flag` : "no still, bright corner (no watermark seen)"}`);
    } catch (err) {
      step(false, "watermark", `${(err as Error)?.message ?? "error"}`);
    }
    return done();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    for (const r of [...first.reels, ...month.reels]) r.mediaUrl = null;
  }
}
