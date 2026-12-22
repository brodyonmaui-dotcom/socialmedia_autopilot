import { beforeEach, describe, expect, it, vi } from "vitest";

const run = vi.hoisted(() => ({ calls: [] as string[][], result: { stdout: "", stderr: "", code: 0 as number | null, timedOut: false, missing: false } }));
vi.mock("../exec.js", async (orig) => ({
  ...(await orig<typeof import("../exec.js")>()),
  runChecked: async (_cmd: string, args: string[]) => {
    run.calls.push(args);
    return run.result;
  },
}));
vi.mock("../probe.js", () => ({ probe: async () => ({ hasAudio: true, durationS: 20 }) }));

const { measureSilences } = await import("../silence.js");

describe("measureSilences", () => {
  beforeEach(() => {
    run.calls = [];
    run.result = { stdout: "", stderr: "[silencedetect] silence_start: 1.5\n[silencedetect] silence_end: 3.25 | silence_duration: 1.75\n", code: 0, timedOut: false, missing: false };
  });

  it("a failed ffmpeg run throws instead of reading as 'no pauses' (or as half the pauses)", async () => {
    run.result.code = 1;
    await expect(measureSilences("take.mp4")).rejects.toMatchObject({ name: "FixError", code: "ffmpeg-failed" });
    run.result.code = null; // killed (out of memory): no exit code
    await expect(measureSilences("take.mp4")).rejects.toMatchObject({ code: "ffmpeg-failed" });
  });

  it("maxS limits how much is read; the default stays 600 s", async () => {
    expect((await measureSilences("take.mp4")).silences).toEqual([{ start: 1.5, end: 3.25 }]);
    await measureSilences("take.mp4", { maxS: 45 });
    expect(run.calls.map((a) => a[a.indexOf("-t") + 1])).toEqual(["600", "45"]);
  });
});
