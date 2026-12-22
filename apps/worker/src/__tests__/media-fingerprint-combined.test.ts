import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { fingerprintFromFrames } from "@autopilot/core";
import { grabFingerprintFrames, grabPosterAndFingerprintFrames, posterAndFingerprintArgs } from "@autopilot/media";
import { HAS_FFMPEG } from "../../../../packages/media/src/__tests__/ffmpeg-available.js";
import { fingerprintFile, posterAndFingerprintFile } from "../jobs/media-fingerprint.js";

/** Golden: poster + fingerprint in ONE ffmpeg process must give the exact fingerprint of the one-process-per-frame path. */
describe("poster + fingerprint in one ffmpeg process", () => {
  it("args: one process, 9 fast input seeks of the same file, 8 raw outputs + 1 poster", () => {
    const a = posterAndFingerprintArgs("/in.mp4", "/p.jpg", Array.from({ length: 8 }, (_, i) => `/f${i}.raw`), 10);
    expect(a.filter((x) => x === "-i")).toHaveLength(9);
    expect(a.filter((x) => x === "-ss")).toHaveLength(9);
    expect(a.indexOf("-ss")).toBeLessThan(a.indexOf("-i"));
    expect(a.filter((x) => x === "rawvideo")).toHaveLength(8);
    expect(a).toContain("/p.jpg");
    expect(a.filter((x) => x === "-map_metadata")).toHaveLength(1); // the poster output drops all metadata
  });

  describe.skipIf(!HAS_FFMPEG)("real ffmpeg", () => {
    const dir = mkdtempSync(join(tmpdir(), "autopilot-fp-golden-"));
    afterAll(() => rmSync(dir, { recursive: true, force: true }));
    const lavfi = (name: string, src: string, secs: number) => {
      const out = join(dir, name);
      execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `${src}=size=240x426:rate=30`, "-t", String(secs), "-pix_fmt", "yuv420p", "-c:v", "libx264", "-g", "15", out]);
      return out;
    };

    it.each([
      ["testsrc2 6 s", "testsrc2", 6],
      ["mandelbrot 3 s", "mandelbrot", 3],
    ] as const)("the fingerprint is byte-identical to the old path (%s) and the poster exists", async (_n, src, secs) => {
      const clip = lavfi(`${src}.mp4`, src, secs);
      const g = await grabFingerprintFrames(clip);
      const old = fingerprintFromFrames(g.durationS, g.frames);
      expect(old).toMatch(/^v1:/);
      const jpg = join(dir, `${src}.jpg`);
      const neu = await posterAndFingerprintFile(clip, jpg, g.durationS);
      expect(neu.fingerprint).toBe(old);
      expect(neu.posterOk).toBe(true);
      expect(existsSync(jpg)).toBe(true);
      const bytes = readFileSync(jpg);
      expect(bytes.subarray(0, 2).toString("hex")).toBe("ffd8");
      expect(bytes.includes(Buffer.from("Exif"))).toBe(false);
      expect(await fingerprintFile(clip, g.durationS)).toBe(old); // the backfill helper (no poster) too
      expect(await fingerprintFile(clip)).toBe(old); // duration probed
      // frame by frame
      const c = await grabPosterAndFingerprintFrames(clip, { durationS: g.durationS });
      expect(c.frames.map((f) => (f ? Buffer.from(f).toString("hex") : null))).toEqual(g.frames.map((f) => (f ? Buffer.from(f).toString("hex") : null)));
    }, 30_000);

    it("an unreadable file never throws: no fingerprint, no poster", async () => {
      const bad = join(dir, "bad.mp4");
      writeFileSync(bad, "not a video");
      const jpg = join(dir, "bad.jpg");
      expect(await posterAndFingerprintFile(bad, jpg, 5)).toEqual({ posterOk: false, fingerprint: null });
      expect(existsSync(jpg)).toBe(false);
    });
  });
});
