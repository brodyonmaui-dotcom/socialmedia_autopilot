import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { grabVisionFrames } from "../vision-frames.js";
import { HAS_FFMPEG } from "./ffmpeg-available.js";

describe.skipIf(!HAS_FFMPEG)("grabVisionFrames: why there are no frames", () => {
  const dir = mkdtempSync(join(tmpdir(), "vision-frames-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("a run killed by the time box is a time-out (worth another try), a broken file is not", async () => {
    const clip = join(dir, "clip.mp4");
    execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=s=640x360:r=30:d=2", clip]);
    await expect(grabVisionFrames(clip, 2, dir, { timeoutMs: 1 })).rejects.toMatchObject({ code: "timeout" });
    const junk = join(dir, "junk.mp4");
    writeFileSync(junk, "not a video");
    await expect(grabVisionFrames(junk, 2, dir)).rejects.toMatchObject({ code: "ffmpeg-failed" });
    expect((await grabVisionFrames(clip, 2, dir)).length).toBeGreaterThan(0);
  });
});
