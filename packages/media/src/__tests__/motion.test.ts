import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { runChecked } from "../exec.js";
import { asMotionProfile, measureMotion, measureMotionDetailed, motionArgs, parseMotionOutput, profileFromParse } from "../motion.js";
import { HAS_FFMPEG } from "./ffmpeg-available.js";

describe("motion profile (pure parts)", () => {
  it("one pass at 160 px / 10 fps, 8-bit, signalstats printed to stdout, video only", () => {
    const a = motionArgs("/t/c.mp4");
    expect(a[a.indexOf("-vf") + 1]).toBe("fps=10,scale=160:-2:flags=fast_bilinear,format=yuv420p,signalstats,metadata=mode=print:file=-");
    expect(a).toEqual(expect.arrayContaining(["-an", "-f", "null"]));
    expect(motionArgs("/t/c.mp4", { scdetThreshold: 10 })[a.indexOf("-vf") + 1]).toContain("signalstats,scdet=threshold=10,metadata");
  });

  it("parses frames, YAVG/YDIF and scene cuts; the first sample copies the second", () => {
    const out = [
      "frame:0    pts:0       pts_time:0",
      "lavfi.signalstats.YAVG=80.5",
      "lavfi.signalstats.YDIF=0",
      "frame:1    pts:1       pts_time:0.1",
      "lavfi.signalstats.YAVG=81",
      "lavfi.signalstats.YDIF=4.25",
      "lavfi.scd.score=15",
      "lavfi.scd.time=0.1",
      "frame:2    pts:2       pts_time:0.2",
      "lavfi.signalstats.YDIF=2",
      "lavfi.signalstats.YAVG=79",
    ].join("\n");
    const p = parseMotionOutput(out);
    expect(p).toEqual({ pts: [0, 0.1, 0.2], motion: [0, 4.25, 2], luma: [80.5, 81, 79], cuts: [0.1] });
    const prof = profileFromParse(p);
    expect(prof).toEqual({ v: 1, fps: 10, motion: [4.25, 4.25, 2], luma: [80.5, 81, 79], durationS: 0.3 });
    expect(asMotionProfile(prof)).toEqual(prof);
    expect(asMotionProfile({ ...prof, v: 2 })).toBeNull();
    expect(asMotionProfile({ ...prof, luma: [1] })).toBeNull();
    expect(asMotionProfile("x")).toBeNull();
  });
});

describe.skipIf(!HAS_FFMPEG)("motion profile (ffmpeg, generated clips)", () => {
  const dir = mkdtempSync(join(tmpdir(), "autopilot-motion-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const ff = async (args: string[]) => {
    const r = await runChecked("ffmpeg", ["-v", "error", "-y", ...args], { timeoutMs: 60_000 });
    if (r.code !== 0) throw new Error(r.stderr.slice(-300));
  };

  it("a moving box reads as motion, a static frame as none; luma follows brightness", async () => {
    const moving = join(dir, "moving.mp4");
    const still = join(dir, "still.mp4");
    // 6 s: the box stands still for 3 s, then moves fast for 3 s.
    await ff([
      "-f", "lavfi", "-i", "color=c=0x303030:s=540x960:r=30:d=6",
      "-f", "lavfi", "-i", "color=c=0xe0e0e0:s=160x260:r=30:d=6",
      "-filter_complex", "[0:v][1:v]overlay=x=190:y='if(lt(t,3),350,350+300*sin(2*PI*1.5*t))'[v]",
      "-map", "[v]", "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", moving,
    ]); // prettier-ignore
    await ff(["-f", "lavfi", "-i", "color=c=0xb0b0b0:s=540x960:r=30:d=4", "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", still]);

    const m = await measureMotion(moving);
    expect(m.fps).toBe(10);
    expect(m.motion.length).toBeGreaterThanOrEqual(59);
    expect(m.durationS).toBeCloseTo(6, 0);
    const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
    const before = mean(m.motion.slice(2, 28));
    const after = mean(m.motion.slice(32, 58));
    expect(before).toBeLessThan(0.5);
    expect(after).toBeGreaterThan(3);

    const s = await measureMotion(still);
    expect(Math.max(...s.motion)).toBeLessThan(0.5);
    expect(mean(s.luma)).toBeGreaterThan(mean(m.luma)); // the brighter frame reads brighter
  }, 60_000);

  it("scdet finds hard cuts at their times", async () => {
    const cuts = join(dir, "cuts.mp4");
    await ff([
      "-f", "lavfi", "-i", "color=c=red:s=360x640:r=30:d=1.5", "-f", "lavfi", "-i", "color=c=blue:s=360x640:r=30:d=2.2",
      "-f", "lavfi", "-i", "color=c=green:s=360x640:r=30:d=1.3",
      "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1[v]", "-map", "[v]", "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", cuts,
    ]); // prettier-ignore
    const r = await measureMotionDetailed(cuts, { scdetThreshold: 10 });
    expect(r.cuts).toEqual([1.5, 3.7]);
  }, 60_000);
});
