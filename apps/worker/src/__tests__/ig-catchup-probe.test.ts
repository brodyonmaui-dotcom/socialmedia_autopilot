import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { FetchLike } from "@autopilot/adapters";
import { runChecked } from "@autopilot/media";
import { HAS_FFMPEG } from "../../../../packages/media/src/__tests__/ffmpeg-available.js";
import { ffmpegCornerStats, looksLikeOverlay, parseSignalStats, runIgMediaProbe, summarizeCorner } from "../jobs/ig-catchup-probe.js";

/** F28 probe gate (`./infra/probe.sh ig-media`) with a fake HTTP client: read-only, one temp download, nothing printed that shouldn't be. */
const root = mkdtempSync(join(tmpdir(), "igprobe-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const SIG = "SIGNATURE-DO-NOT-PRINT";

function fakeGraph(o: { audioField?: boolean; files?: boolean } = {}) {
  const calls: string[] = [];
  const reels = Array.from({ length: 7 }, (_, i) => ({
    id: `1790000000000000${i}`,
    caption: `reel ${i}`,
    media_type: "VIDEO",
    media_product_type: "REELS",
    ...(o.audioField === false ? {} : { media_audio_type: i % 2 ? "MUSIC" : "ORIGINAL_SOUND" }),
    is_shared_to_feed: i !== 3,
    timestamp: new Date(Date.UTC(2026, 10, 28 - i * 3)).toISOString(),
    permalink: `https://www.instagram.com/reel/FAKE${i}/`,
    ...(o.files === false || i === 2 ? {} : { media_url: `https://cdn.example.invalid/v/${i}.mp4?sig=${SIG}` }),
  }));
  const fetch: FetchLike = async (url) => {
    calls.push(url);
    if (url.startsWith("https://cdn.example.invalid/")) return new Response(new Uint8Array(2_500_000), { headers: { "content-type": "video/mp4" } });
    if (o.audioField === false && url.includes("media_audio_type")) return new Response(JSON.stringify({ error: { code: 100, message: "(#100) Tried accessing nonexisting field (media_audio_type)" } }), { status: 400 });
    return new Response(JSON.stringify({ data: reels }), { headers: { "content-type": "application/json" } });
  };
  return { fetch, calls };
}

describe("runIgMediaProbe (fake HTTP client)", () => {
  const ig = { accessToken: "EAAfake", igUserId: "17841400000000000" };
  const probeFile = async () => ({ width: 1080, height: 1920, durationS: 23.4, bitRate: 8_100_000, videoCodec: "h264", audioCodec: "aac" });
  const cornerStats = async () => [
    { corner: "TL" as const, avg: 40, sd: 9, max: 180, frames: 23 },
    { corner: "TR" as const, avg: 42, sd: 8, max: 190, frames: 23 },
    { corner: "BL" as const, avg: 30, sd: 7, max: 120, frames: 23 },
    { corner: "BR" as const, avg: 120, sd: 0.8, max: 240, frames: 23 },
  ];

  it("prints the first 5 reels, downloads ONE file (original sound first) to a temp file, ffprobe + corner stats, deletes it", async () => {
    const g = fakeGraph();
    const tmp = mkdtempSync(join(root, "p-"));
    const r = await runIgMediaProbe({ instagram: ig, fetch: g.fetch, probeFile, cornerStats, tmpDir: () => tmp, now: () => new Date("2026-12-01T00:00:00Z") });
    const text = r.lines.join("\n");
    expect(r.ok).toBe(true);
    expect(r.lines.filter((l) => l.startsWith("  reel "))).toHaveLength(5);
    expect(text).toContain("reel 17900000000000000 · REELS · audio ORIGINAL_SOUND · shared_to_feed yes · file yes");
    expect(text).toContain("reel 17900000000000003 · REELS · audio MUSIC · shared_to_feed no · file yes");
    expect(text).toContain("reel 17900000000000002 · REELS · audio ORIGINAL_SOUND · shared_to_feed yes · file no");
    expect(text).toMatch(/PASS ig-media\.ffprobe — 1080x1920 · 8\.1 Mbps · 23\.4 s/);
    expect(text).toMatch(/BR 120\/0\.8\/240 → a still, bright corner \(BR\): possible watermark/);
    expect(g.calls.filter((u) => u.startsWith("https://cdn.example.invalid/"))).toHaveLength(1); // ONE download
    expect(g.calls.find((u) => u.startsWith("https://cdn.example.invalid/"))).toContain("/v/0.mp4"); // original sound first
    expect(text).not.toContain(SIG);
    expect(text).not.toContain("cdn.example");
    expect(text).not.toContain("EAAfake");
    expect(existsSync(tmp)).toBe(false); // temp file and dir deleted
  });

  it("no file on the first page, or a Graph version without media_audio_type: says so", async () => {
    const none = await runIgMediaProbe({ instagram: ig, fetch: fakeGraph({ files: false }).fetch, probeFile, cornerStats, tmpDir: () => mkdtempSync(join(root, "q-")) });
    expect(none.ok).toBe(false);
    expect(none.lines.join("\n")).toContain("FAIL ig-media.download — no reel on the first page has a file to download");
    const noAudio = await runIgMediaProbe({ instagram: ig, fetch: fakeGraph({ audioField: false }).fetch, probeFile, cornerStats, tmpDir: () => mkdtempSync(join(root, "r-")) });
    expect(noAudio.lines.join("\n")).toContain("media_audio_type NOT accepted");
    const noCreds = await runIgMediaProbe({ instagram: null });
    expect(noCreds.ok).toBe(false);
  });

  it("signalstats parsing and the overlay hint", () => {
    const text = "frame:0    pts:0       pts_time:0\nlavfi.signalstats.YMIN=16\nlavfi.signalstats.YAVG=100.5\nlavfi.signalstats.YMAX=235\nframe:1    pts:1       pts_time:1\nlavfi.signalstats.YAVG=101.5\nlavfi.signalstats.YMAX=237\n";
    const frames = parseSignalStats(text);
    expect(frames).toEqual([{ yavg: 100.5, ymax: 235 }, { yavg: 101.5, ymax: 237 }]);
    const s = summarizeCorner("BR", [...frames, { yavg: 101, ymax: 236 }]);
    expect(s).toMatchObject({ corner: "BR", avg: 101, max: 236, frames: 3 });
    expect(looksLikeOverlay(s)).toBe(true);
    expect(looksLikeOverlay({ ...s, sd: 12 })).toBe(false);
  });

  it.skipIf(!HAS_FFMPEG)("real ffmpeg: corner stats from one pass (a white box in the bottom-right corner reads as a still, bright corner)", async () => {
    const dir = mkdtempSync(join(root, "ff-"));
    const clip = join(dir, "box.mp4");
    const r = await runChecked("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=360x640:r=10:d=4", "-vf", "drawbox=x=280:y=580:w=70:h=50:color=white:t=fill", "-c:v", "libx264", "-pix_fmt", "yuv420p", clip], { timeoutMs: 60_000 });
    expect(r.code).toBe(0);
    const stats = await ffmpegCornerStats(clip, 4);
    expect(stats.map((s) => s.corner)).toEqual(["TL", "TR", "BL", "BR"]);
    for (const s of stats) expect(s.frames).toBeGreaterThanOrEqual(3);
    const br = stats.find((s) => s.corner === "BR")!;
    expect(br.max).toBeGreaterThanOrEqual(200);
    expect(br.sd).toBeLessThan(2.5);
  });
});
