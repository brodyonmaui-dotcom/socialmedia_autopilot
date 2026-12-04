import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { runChecked } from "../exec.js";
import { asVisionLabels, clipExercise, posingWindows, VISION_ACTIVITIES, VISION_VERSION, visionBlockedMask, visionFrameArgs, visionFrameTimes, visionRepMask } from "../vision.js";
import { grabVisionFrames } from "../vision-frames.js";
import { HAS_FFMPEG } from "./ffmpeg-available.js";

describe("vision labels (pure parts)", () => {
  it("six frame times, evenly spread, clear of the ends", () => {
    expect(visionFrameTimes(12)).toEqual([1, 3, 5, 7, 9, 11]);
    expect(visionFrameTimes(0)).toEqual([]);
    expect(visionFrameTimes(30, 3)).toEqual([5, 15, 25]);
  });

  it("one 360 px frame, every tag dropped, bitexact JPEG", () => {
    const a = visionFrameArgs("/in.mp4", "/out.jpg", 2.5);
    expect(a.slice(a.indexOf("-ss"), a.indexOf("-ss") + 4)).toEqual(["-ss", "2.5", "-i", "/in.mp4"]);
    expect(a).toEqual(expect.arrayContaining(["-map_metadata", "-1", "-map_chapters", "-an", "-sn", "-dn", "+bitexact", "-frames:v", "1"]));
    expect(a[a.indexOf("-vf") + 1]).toBe("scale=360:-2");
    expect(a[a.length - 1]).toBe("/out.jpg");
  });

  it("the cache: only the same version and the same file count; malformed data is ignored", () => {
    const v = { v: VISION_VERSION, key: "library/a.mp4", model: "claude-haiku-5-5", costCents: 0.03, frames: [{ t: 1, activity: "rep", exercise: "squat" }, { t: 3, activity: "walking" }, { t: 5, activity: "posing" }], at: "2026-12-03T00:00:00Z" };
    expect(asVisionLabels(v, "library/a.mp4")).toEqual(v);
    expect(asVisionLabels(v, "library/b.mp4")).toBeNull();
    // F33 bumped the version (vocabulary ids, "posing"): labels cached before read as absent and are asked again lazily.
    expect(VISION_VERSION).toBe(2);
    expect(VISION_ACTIVITIES).toContain("posing");
    expect(asVisionLabels({ ...v, v: 1 })).toBeNull();
    expect(asVisionLabels({ ...v, v: 3 })).toBeNull();
    expect(asVisionLabels({ ...v, frames: [{ t: 1, activity: "dancing" }] })).toBeNull();
    expect(asVisionLabels(null)).toBeNull();
  });

  it("masks: blocked near walking/setup frames; rep frames open ±1 s", () => {
    const frames = [
      { t: 1, activity: "rep" as const },
      { t: 3, activity: "walking" as const },
      { t: 5, activity: "setup" as const },
    ];
    const blocked = visionBlockedMask(frames, 60, 10, ["walking"]);
    expect(blocked.slice(24, 36).every(Boolean)).toBe(true);
    expect(blocked[20]).toBe(false);
    expect(blocked[50]).toBe(false);
    expect(visionBlockedMask(frames, 60, 10, ["walking", "setup"])[50]).toBe(true);
    const rep = visionRepMask(frames, 60, 10);
    expect(rep.slice(0, 20).every(Boolean)).toBe(true);
    expect(rep[25]).toBe(false);
  });
});

describe("vision vocabulary mapping (F33)", () => {
  const f = (t: number, activity: "rep" | "rest" | "posing" | "walking", exercise?: string) => ({ t, activity, ...(exercise ? { exercise } : {}) });
  it("the clip's exercise: the id most frames name (rep frames count double), ids outside the vocabulary ignored", () => {
    expect(clipExercise([f(1, "rep", "squat"), f(2, "rep", "squat"), f(3, "rest", "leg-press")])?.id).toBe("squat");
    expect(clipExercise([f(1, "rest", "leg-press"), f(2, "rest", "leg-press"), f(3, "rep", "squat")])?.id).toBe("leg-press"); // 2 vs 2: the earliest
    expect(clipExercise([f(1, "rest", "leg-press"), f(2, "rest", "leg-press"), f(3, "rest", "leg-press"), f(4, "rep", "squat")])?.id).toBe("leg-press");
    expect(clipExercise([f(1, "rep", "made-up-lift")])).toBeNull();
    expect(clipExercise([f(1, "rep", "Lat Pulldown")])?.id).toBe("lat-pulldown"); // a loose name the vocabulary knows
  });

  it("falls back to the clip or folder name, else null", () => {
    expect(clipExercise(null, "Incline DB press 3.MOV")?.id).toBe("incline-dumbbell-press");
    expect(clipExercise([], "IMG_1.MOV", "Hack squat")?.id).toBe("hack-squat");
    expect(clipExercise([f(1, "rep")], "IMG_1.MOV", "Leg day")).toBeNull();
  });

  it("posing windows: ±1.5 s around posing frames, merged, inside the clip", () => {
    expect(posingWindows([f(1, "posing"), f(2.5, "posing"), f(9, "rep"), f(11.5, "posing")], 12)).toEqual([
      [0, 4],
      [10, 12],
    ]);
    expect(posingWindows(null, 10)).toEqual([]);
  });
});

describe.skipIf(!HAS_FFMPEG)("vision frames (ffmpeg)", () => {
  const dir = mkdtempSync(join(tmpdir(), "autopilot-vision-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("grabs six bare 360 px JPEGs (no EXIF) from a clip that carries a location tag", async () => {
    const clip = join(dir, "c.mp4");
    const r = await runChecked("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=s=540x960:r=30:d=6", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-metadata", "location=+12.3456-045.6789/", clip], { timeoutMs: 60_000 });
    expect(r.code).toBe(0);
    const frames = await grabVisionFrames(clip, 6, dir);
    expect(frames.map((f) => f.t)).toEqual([0.5, 1.5, 2.5, 3.5, 4.5, 5.5]);
    for (const f of frames) {
      expect(f.jpeg[0]).toBe(0xff);
      expect(f.jpeg[1]).toBe(0xd8);
      expect(f.jpeg.includes(Buffer.from("Exif"))).toBe(false);
      expect(f.jpeg.includes(Buffer.from("12.3456"))).toBe(false);
    }
    writeFileSync(join(dir, "probe.jpg"), frames[0]!.jpeg);
    const probe = await runChecked("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", join(dir, "probe.jpg")]);
    expect(probe.stdout.trim()).toBe("360,640");
  }, 60_000);
});
