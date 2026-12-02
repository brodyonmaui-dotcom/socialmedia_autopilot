import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { runEdl, studioFonts } from "../edl-run.js";
import { EDL_LIMITS, edlPieceArgs, outputDuration, parseEdl, type Edl } from "../edl.js";
import { runChecked } from "../exec.js";
import { probeLocationTagKeys } from "../probe.js";
import { HAS_FFMPEG } from "./ffmpeg-available.js";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";

describe("edlPieceArgs (pure)", () => {
  it("seeks the input, cuts the window at its speed, fits 1080x1920 at 30 fps, PCM audio, exact length, no metadata", () => {
    const args = edlPieceArgs({ mediaId: A, inS: 2.5, outS: 4, speed: 0.75 }, "fill", "/t/a.mp4", "/t/p.mkv");
    expect(args.slice(args.indexOf("-ss"), args.indexOf("-i") + 2)).toEqual(["-ss", "2.5", "-t", "2", "-i", "/t/a.mp4"]);
    const g = args[args.indexOf("-filter_complex") + 1]!;
    expect(g).toContain("[0:v:0]trim=start=0:end=1.5,setpts=(PTS-STARTPTS)/0.75,fps=30,scale=1080:1920");
    expect(g).toContain("atempo=0.75");
    expect(g).toContain("apad=whole_dur=2,atrim=end=2");
    expect(args).toEqual(expect.arrayContaining(["pcm_s16le", "-map_metadata", "-1"]));
    expect(args[args.lastIndexOf("-t") + 1]).toBe("2");
    const silent = edlPieceArgs({ mediaId: A, inS: 0, outS: 1, speed: 1 }, "fit", "/t/a.mp4", "/t/p.mkv", false);
    expect(silent).not.toContain("-ss");
    expect(silent[silent.indexOf("-filter_complex") + 1]).toContain("anullsrc");
  });
});

/** Mean RGB of the frame at `t` (1×1 scale = the average colour). */
async function colourAt(path: string, t: number): Promise<[number, number, number]> {
  const r = spawnSync("ffmpeg", ["-v", "error", "-ss", String(t), "-i", path, "-frames:v", "1", "-vf", "scale=1:1:flags=area", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
  const b = r.stdout;
  return [b[0] ?? 0, b[1] ?? 0, b[2] ?? 0];
}
const dominant = ([r, g, b]: [number, number, number]) => (r > g + 60 && r > b + 60 ? "red" : g > r + 60 && g > b + 60 ? "green" : b > r + 60 && b > g + 60 ? "blue" : "other");

describe.skipIf(!HAS_FFMPEG)("runEdl piecewise (ffmpeg, > singlePassMaxClips clips)", () => {
  const dir = mkdtempSync(join(tmpdir(), "autopilot-edl-pw-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const ff = async (args: string[]) => {
    const r = await runChecked("ffmpeg", ["-v", "error", "-y", ...args], { timeoutMs: 60_000 });
    if (r.code !== 0) throw new Error(r.stderr.slice(-300));
  };

  it("keeps the order and the cut points of every piece (input seeking lands on the right frames)", async () => {
    const a = join(dir, "a.mp4"); // red for 3 s, then blue for 3 s
    const b = join(dir, "b.mp4"); // green, silent
    await ff([
      "-f", "lavfi", "-i", "color=c=red:s=360x640:r=30:d=3", "-f", "lavfi", "-i", "color=c=blue:s=360x640:r=30:d=3",
      "-f", "lavfi", "-i", "sine=f=330:d=6:sample_rate=48000",
      "-filter_complex", "[0:v][1:v]concat=n=2:v=1[v]", "-map", "[v]", "-map", "2:a",
      "-c:v", "libx264", "-preset", "veryfast", "-g", "60", "-pix_fmt", "yuv420p", "-c:a", "aac", "-metadata", "location=+00.0000+000.0000/", a,
    ]); // prettier-ignore
    await ff(["-f", "lavfi", "-i", "color=c=green:s=360x640:r=30:d=6", "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", b]);
    const parsed = parseEdl({
      v: 1,
      fit: "fill",
      clips: [
        { mediaId: A, inS: 0.5, outS: 1.5, speed: 1 }, // red    0–1
        { mediaId: B, inS: 2, outS: 3, speed: 1 }, //     green  1–2
        { mediaId: A, inS: 3.2, outS: 4.7, speed: 1.25 }, // blue 2–3.2
        { mediaId: B, inS: 0, outS: 0.6, speed: 0.75 }, // green 3.2–4
        { mediaId: A, inS: 1, outS: 2, speed: 1 }, //     red    4–5
        { mediaId: A, inS: 4, outS: 5, speed: 1 }, //     blue   5–6
      ],
      texts: [{ text: "Quick check-in", startS: 0, endS: 1, position: "top", style: "bold" }],
      sound: null,
      originalVolume: 0.5,
      coverS: 2.5,
    });
    expect(parsed.ok).toBe(true);
    const edl = (parsed as { ok: true; edl: Edl }).edl;
    expect(edl.clips.length).toBeGreaterThan(EDL_LIMITS.singlePassMaxClips);
    const out = join(dir, "out.mp4");
    const fonts = studioFonts();
    const r = await runEdl(edl, { clipPaths: edl.clips.map((c) => (c.mediaId === A ? a : b)), fontPath: fonts.bold, plainFontPath: fonts.plain, outPath: out });
    expect(Math.abs(r.durationS - outputDuration(edl))).toBeLessThan(0.1);
    expect(r.after).toMatchObject({ width: 1080, height: 1920 });
    const expectAt: Array<[number, string]> = [
      [0.5, "red"],
      [1.5, "green"],
      [2.6, "blue"],
      [3.6, "green"],
      [4.5, "red"],
      [5.5, "blue"],
    ];
    for (const [t, c] of expectAt) expect([t, dominant(await colourAt(out, t))]).toEqual([t, c]);
    expect(await probeLocationTagKeys(out)).toEqual([]);
    expect(readdirSync(dir).filter((f) => f.startsWith(".edl-pieces-"))).toEqual([]); // pieces cleaned up
  }, 180_000);
});
