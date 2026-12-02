import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { runChecked } from "../exec.js";
import { audioCharacter, measureExample, proposeStyle, shotLengthsFromCuts, summarizeExamples, type ExampleMeasurement } from "../style-learn.js";
import { DEFAULT_STYLES, parseStyle } from "../style.js";
import { HAS_FFMPEG } from "./ffmpeg-available.js";

const music = { kind: "music" as const, speechRatio: 0, silentRatio: 0, pausesPerMin: 0, heuristic: true as const };
const m = (o: Partial<ExampleMeasurement>): ExampleMeasurement => ({ durationS: 10, cuts: [], shotLengths: [10], motionMean: 5, audio: music, ...o });

describe("style-learn (pure)", () => {
  it("shot lengths from cuts include the first and last piece", () => {
    expect(shotLengthsFromCuts([1.5, 3.7], 5)).toEqual([1.5, 2.2, 1.3]);
    expect(shotLengthsFromCuts([], 4)).toEqual([4]);
  });

  it("audio heuristic: no pauses = music, frequent short pauses = voice, mostly quiet = silent", () => {
    expect(audioCharacter([], 30, true).kind).toBe("music");
    const speech = Array.from({ length: 12 }, (_, i) => ({ start: 1 + i * 2.4, end: 1.4 + i * 2.4 }));
    expect(audioCharacter(speech, 30, true)).toMatchObject({ kind: "voice", heuristic: true });
    expect(audioCharacter([{ start: 0, end: 30 }], 30, true).kind).toBe("silent");
    expect(audioCharacter([], 30, false).kind).toBe("silent");
  });

  it("proposes a clamped style from the measurements and keeps speed, hook text and framing", () => {
    const fast = [m({ durationS: 18, shotLengths: [0.8, 1, 1.2, 1, 0.9, 1.1], motionMean: 8 }), m({ durationS: 22, shotLengths: [1.2, 1.4, 1, 0.8], motionMean: 6 })];
    const p = proposeStyle({ ...DEFAULT_STYLES.workout, speed: 1.25, fit: "fit" }, summarizeExamples(fast));
    expect(parseStyle(p).ok).toBe(true);
    expect(p.lengthS).toEqual([16.2, 24.2]);
    expect(p.shotS[0]).toBeGreaterThanOrEqual(0.8);
    expect(p.shotS[1]).toBeLessThanOrEqual(1.25);
    expect(p).toMatchObject({ beatSync: true, pick: "action", maxClips: 5, originalVolume: 0.15, speed: 1.25, fit: "fit" });

    const still = proposeStyle(DEFAULT_STYLES.physique, summarizeExamples([m({ durationS: 70, shotLengths: [70], motionMean: 0.5, audio: { ...music, kind: "voice" } })]));
    expect(still).toMatchObject({ pick: "steady", beatSync: false, maxClips: 1, originalVolume: 1, music: { mode: "none" } });
    expect(still.lengthS).toEqual([56, 60]); // clamped to 60
    expect(still.shotS).toEqual([3, 6]);
  });
});

describe.skipIf(!HAS_FFMPEG)("style-learn (ffmpeg, generated examples with known cuts)", () => {
  const dir = mkdtempSync(join(tmpdir(), "autopilot-stylelearn-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const ff = async (args: string[]) => {
    const r = await runChecked("ffmpeg", ["-v", "error", "-y", ...args], { timeoutMs: 60_000 });
    if (r.code !== 0) throw new Error(r.stderr.slice(-300));
  };

  it("finds the cut points and a continuous music bed; a pausing voice reads as voice", async () => {
    const cut = join(dir, "cut.mp4");
    const colours = ["red", "blue", "green", "yellow", "black"];
    const lens = [1.5, 2.2, 1.3, 2, 1];
    await ff([
      ...colours.flatMap((col, i) => ["-f", "lavfi", "-i", `color=c=${col}:s=360x640:r=30:d=${lens[i]}`]),
      "-f", "lavfi", "-i", "sine=f=330:d=8:sample_rate=48000,volume=0.6",
      "-filter_complex", `${colours.map((_, i) => `[${i}:v]`).join("")}concat=n=5:v=1[v]`,
      "-map", "[v]", "-map", "5:a", "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", cut,
    ]); // prettier-ignore
    const a = await measureExample(cut);
    expect(a.cuts).toEqual([1.5, 3.7, 5, 7]);
    expect(a.shotLengths).toEqual([1.5, 2.2, 1.3, 2, 1]);
    expect(a.durationS).toBeCloseTo(8, 0);
    expect(a.audio.kind).toBe("music");

    const voice = join(dir, "voice.mp4");
    // Tone bursts 0.9 s on / 0.3 s off: speech-like pauses on the voice band.
    await ff([
      "-f", "lavfi", "-i", "color=c=0x606060:s=360x640:r=30:d=12",
      "-f", "lavfi", "-i", "sine=f=700:d=12:sample_rate=48000,volume='if(lt(mod(t,1.2),0.9),1,0)':eval=frame",
      "-map", "0:v", "-map", "1:a", "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", voice,
    ]); // prettier-ignore
    const v = await measureExample(voice);
    expect(v.audio.kind).toBe("voice");
    expect(v.cuts).toEqual([]);
    expect(v.motionMean).toBeLessThan(1);
  }, 90_000);
});
