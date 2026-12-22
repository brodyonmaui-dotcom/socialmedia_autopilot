import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { runChecked } from "../exec.js";
import { probe, type ProbeResult } from "../probe.js";
import { buildLongRawQa, isLongRaw, rawSampleArgs, runLongRawQa } from "../qa.js";
import { HAS_FFMPEG } from "./ffmpeg-available.js";

const facts = (over: Partial<ProbeResult> = {}): ProbeResult => ({ width: 1080, height: 1920, fps: 30, durationS: 3600, hasAudio: true, hasLocationTags: false, videoCodec: "h264", audioCodec: "aac", ...over });
const codes = (q: { issues: Array<{ code: string }> }) => q.issues.map((i) => i.code);

describe("QA of a long raw recording", () => {
  it("only raw takes over 10 minutes", () => {
    expect([isLongRaw("raw", 601), isLongRaw("raw", 600), isLongRaw("final", 5400), isLongRaw("raw", null)]).toEqual([true, false, false, false]);
  });

  it("the file's facts and 'no sound' count; length and level don't; unmeasured sound isn't called silent", () => {
    expect(codes(buildLongRawQa(facts(), { integratedLufs: -33, truePeakDb: -12 }))).toEqual([]);
    expect(codes(buildLongRawQa(facts(), null))).toEqual(["no-sound"]);
    expect(codes(buildLongRawQa(facts(), undefined))).toEqual([]);
    expect(codes(buildLongRawQa(facts({ hasAudio: false }), undefined))).toEqual(["no-sound"]);
    const q = buildLongRawQa(facts({ width: 1920, height: 1080 }), undefined);
    expect(codes(q)).toEqual(["landscape"]);
    expect(q).toMatchObject({ version: 2 });
    expect(q.pending).toBeUndefined();
  });

  it("a sample seeks before the input and never touches the picture", () => {
    const a = rawSampleArgs("/x.mp4", 1800.4);
    expect(a.indexOf("-ss")).toBeLessThan(a.indexOf("-i"));
    expect(a[a.indexOf("-t") + 1]).toBe("20");
    expect(a).toContain("-vn");
    expect(a.join(" ")).not.toMatch(/blackdetect|freezedetect|0:v/);
  });

  describe.skipIf(!HAS_FFMPEG)("real ffmpeg, a 20 min file", () => {
    const dir = mkdtempSync(join(tmpdir(), "autopilot-rawqa-"));
    afterAll(() => rmSync(dir, { recursive: true, force: true }));
    const make = async (name: string, audio: string) => {
      const out = join(dir, name);
      const r = await runChecked("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=gray:s=108x192:r=2", "-f", "lavfi", "-i", audio, "-t", "1200", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-b:a", "32k", out]);
      expect(r.code).toBe(0);
      return out;
    };
    it("hears speech that is only in the middle, and tells a dead mic", async () => {
      const mid = await make("mid.mp4", "sine=f=300:r=16000,volume='if(between(t,500,700),1,0)':eval=frame");
      expect((await runLongRawQa(mid, await probe(mid))).loudness!.integratedLufs).toBeGreaterThan(-40);
      const dead = await make("dead.mp4", "anullsrc=r=16000:cl=mono");
      expect(codes(await runLongRawQa(dead, await probe(dead)))).toContain("no-sound");
    }, 60_000);
  });
});
