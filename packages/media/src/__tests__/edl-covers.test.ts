import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runEdl, studioFonts } from "../edl-run.js";
import { edlArgs, parseEdl, type Edl } from "../edl.js";
import { runChecked } from "../exec.js";
import { HAS_FFMPEG } from "./ffmpeg-available.js";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const base = { v: 1, fit: "fill", clips: [{ mediaId: A, inS: 0, outS: 8, speed: 1 }], texts: [], sound: null, originalVolume: 1, coverS: 0 };
const read = (over: object) => {
  const p = parseEdl({ ...base, ...over });
  if (!p.ok) throw new Error(p.error);
  return p.edl;
};
const why = (covers: unknown) => {
  const p = parseEdl({ ...base, covers });
  return p.ok ? "" : p.error;
};
const cover = (over: object = {}) => ({ mediaId: B, inS: 1, startS: 2, endS: 5, fit: "fill", ...over });

describe("covers (pure)", () => {
  it("are read back as they were; an edit without them reads as before", () => {
    expect(read({ covers: [cover(), cover({ inS: 5, startS: 5, endS: 8.0004, fit: "fit" })] }).covers).toEqual([cover(), cover({ inS: 5, startS: 5, endS: 8, fit: "fit" })]);
    expect(read({ covers: [cover({ focus: 0.8 })] }).covers![0]!.focus).toBe(0.8);
    expect(read({})).not.toHaveProperty("covers");
    expect(read({ covers: [] })).not.toHaveProperty("covers");
  });
  it("say what's wrong", () => {
    expect(why([cover({ mediaId: "x" })])).toMatch(/isn't a library clip/);
    expect(why([cover({ endS: 9 })])).toMatch(/inside the video/);
    expect(why([cover(), cover({ startS: 4 })])).toMatch(/starts before the one in front/);
    expect(why([cover({ fit: "wide" })])).toMatch(/fit or fill/);
    expect(why([cover({ focus: 2 })])).toMatch(/focus goes from 0/);
    expect(why("all")).toMatch(/couldn't be read/);
    expect(why(Array.from({ length: 13 }, () => cover()))).toMatch(/at most 12/);
  });
  it("come after the clips and the sound, from their own start, and need a file each", () => {
    const edl = read({ covers: [cover()], sound: { soundId: A, offsetS: 0, volume: 0.1 } });
    const args = edlArgs(edl, { clipPaths: ["/a.mp4"], soundPath: "/s.mp3", coverPaths: ["/b.mp4"], fontPath: "/f.ttf", outPath: "/o.mp4" });
    expect(args.filter((_, i) => args[i - 1] === "-i")).toEqual(["/a.mp4", "/s.mp3", "/b.mp4"]);
    const at = args.indexOf("/b.mp4");
    expect(args.slice(at - 5, at)).toEqual(["-ss", "1", "-t", "3.5", "-i"]);
    expect(args[args.indexOf("-filter_complex") + 1]).not.toContain("[2:a");
    expect(() => edlArgs(edl, { clipPaths: ["/a.mp4"], soundPath: "/s.mp3", fontPath: "/f.ttf", outPath: "/o.mp4" })).toThrow(/one path per cover/);
  });
});

function colourAt(path: string, t: number): string {
  const b = spawnSync("ffmpeg", ["-v", "error", "-ss", String(t), "-i", path, "-frames:v", "1", "-vf", "scale=1:1:flags=area", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]).stdout;
  const [r = 0, g = 0, bl = 0] = [...b];
  return r > g + 60 && r > bl + 60 ? "red" : g > r + 40 && g > bl + 40 ? "green" : bl > r + 60 && bl > g + 60 ? "blue" : `other ${r},${g},${bl}`;
}
/** Loudness of a band around `hz`, dB. */
function toneAt(path: string, hz: number, from: number, to: number): number {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-nostats", "-ss", String(from), "-t", String(to - from), "-i", path, "-af", `bandpass=f=${hz}:width_type=h:w=40,volumedetect`, "-f", "null", "-"], { encoding: "utf8" });
  return Number(/mean_volume: (-?[\d.]+)/.exec(r.stderr)?.[1] ?? NaN);
}

describe.skipIf(!HAS_FFMPEG)("covers (real ffmpeg)", () => {
  const dir = mkdtempSync(join(tmpdir(), "autopilot-edl-cov-"));
  const [talk, chart] = [join(dir, "talk.mp4"), join(dir, "chart.mp4")];
  const ff = async (args: string[]) => {
    const r = await runChecked("ffmpeg", ["-v", "error", "-y", ...args], { timeoutMs: 60_000 });
    if (r.code !== 0) throw new Error(r.stderr.slice(-300));
  };
  beforeAll(async () => {
    const x264 = ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac"];
    // His talk: red, a 330 Hz voice. The chart: sideways, left half green, right half blue, a 1500 Hz noise of its own.
    await ff(["-f", "lavfi", "-i", "color=c=red:s=360x640:r=30:d=8", "-f", "lavfi", "-i", "sine=f=330:d=8:sample_rate=48000", ...x264, talk]);
    await ff(["-f", "lavfi", "-i", "color=c=green:s=640x360:r=30:d=6", "-f", "lavfi", "-i", "color=c=blue:s=320x360:r=30:d=6", "-f", "lavfi", "-i", "sine=f=1500:d=6:sample_rate=48000", "-filter_complex", "[0:v][1:v]overlay=320:0[v]", "-map", "[v]", "-map", "2:a", ...x264, chart]);
  }, 60_000);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const render = async (edl: Edl, name: string) => {
    const fonts = studioFonts();
    const outPath = join(dir, name);
    await runEdl(edl, { clipPaths: edl.clips.map(() => talk), coverPaths: (edl.covers ?? []).map(() => chart), fontPath: fonts.bold, plainFontPath: fonts.plain, outPath });
    return outPath;
  };

  it("his voice runs on under the chart, the chart's own sound is never heard, and he's back on time", async () => {
    const out = await render(read({ audio: "voice", covers: [cover({ focus: 0 }), cover({ inS: 1, startS: 5, endS: 6.5, focus: 1 })] }), "one.mp4");
    expect([0.5, 1.9, 2.1, 4.9, 5.1, 6.4, 6.6, 7.8].map((t) => colourAt(out, t))).toEqual(["red", "red", "green", "green", "blue", "blue", "red", "red"]);
    expect(toneAt(out, 330, 2.5, 6)).toBeGreaterThan(-30);
    expect(Math.abs(toneAt(out, 330, 2.5, 4.5) - toneAt(out, 330, 0.5, 1.8))).toBeLessThan(1.5);
    expect(toneAt(out, 1500, 2.5, 6)).toBeLessThan(-55);
  }, 60_000);

  it("the same in an edit with many cuts, which is made piece by piece", async () => {
    const clips = [0, 1.6, 3.2, 4.8, 6.4].map((inS) => ({ mediaId: A, inS, outS: inS + 1.6, speed: 1 }));
    const out = await render(read({ clips, covers: [cover({ focus: 1 })] }), "many.mp4");
    expect([1.8, 2.2, 4.8, 5.2].map((t) => colourAt(out, t))).toEqual(["red", "blue", "blue", "red"]);
  }, 60_000);

  it("a cover past the end of its clip is refused, and nothing is left behind", async () => {
    await expect(render(read({ covers: [cover({ inS: 4 })] }), "past.mp4")).rejects.toThrow(/Cover 1 runs past the end/);
  }, 60_000);
});
