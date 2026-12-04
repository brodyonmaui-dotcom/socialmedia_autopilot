import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { runChecked } from "../exec.js";
import { measureExample, type ExampleMeasurement } from "../style-learn.js";
import { proposeTemplateParams, templateMeasurement, textFrameTimes } from "../template-learn.js";
import { DEFAULT_TEMPLATE_PARAMS, TEMPLATE_PARAM_BOUNDS } from "../template-settings.js";
import { HAS_FFMPEG } from "./ffmpeg-available.js";

/** F33: learning a template's parameters from examples (other creators' videos): measured stats → bounded params. */
const music = { kind: "music" as const, speechRatio: 0, silentRatio: 0, pausesPerMin: 0, heuristic: true as const };
const ex = (shots: number[]): ExampleMeasurement => {
  const cuts: number[] = [];
  let t = 0;
  for (const s of shots.slice(0, -1)) cuts.push(Math.round((t += s) * 100) / 100);
  return { durationS: shots.reduce((a, b) => a + b, 0), cuts, shotLengths: shots, motionMean: 5, audio: music };
};

describe("template learning (pure)", () => {
  // Two split-breakdown-like examples: a 1.3 s hook pair, then ~1.5 s flashes, the last held 1.6 s.
  const split = [ex([1.3, 1.2, 1.5, 1.4, 1.6, 1.5, 1.4, 1.5, 1.6, 1.5, 1.4, 1.6]), ex([1.4, 1.3, 1.6, 1.5, 1.4, 1.7, 1.5, 1.6, 1.5, 1.6])];

  it("pools the examples: inner shots (not the hook or the end), first and last shots, the audio", () => {
    const m = templateMeasurement(split);
    expect(m).toMatchObject({ examples: 2, firstShotS: 1.35, lastShotS: 1.6, audio: "music", text: null, shotsPerVideo: 11 });
    expect(m.shotS.p25).toBeGreaterThanOrEqual(1.4);
    expect(m.shotS.p75).toBeLessThanOrEqual(1.6);
  });

  it("split breakdown: flashes, hook shot, last shot and the cap from the examples, inside the bounds", () => {
    const p = proposeTemplateParams("split-breakdown", DEFAULT_TEMPLATE_PARAMS["split-breakdown"], templateMeasurement(split));
    expect(p.flashS[0]).toBeGreaterThanOrEqual(1.4);
    expect(p.flashS[1]).toBeLessThanOrEqual(1.6);
    expect(p).toMatchObject({ hookShotS: 1.35, lastS: 1.6, capS: 18 });
    expect(p.titleY).toBe(DEFAULT_TEMPLATE_PARAMS["split-breakdown"].titleY); // no text read: unchanged
  });

  it("day breakdown: shots, hook, outro and length; text heights from the frame reading", () => {
    const day = [ex([3.2, 7, 6.8, 7.4, 6.5, 7.1, 4]), ex([3.8, 6.5, 7.5, 6.9, 7, 3.6])];
    const texts = [
      [{ t: 0.5, ys: [0.45] }, { t: 5, ys: [0.78] }, { t: 12, ys: [0.79] }],
      [{ t: 0.5, ys: [0.47, 0.53] }, { t: 6, ys: [0.81] }],
    ];
    const m = templateMeasurement(day, texts);
    expect(m.text).toMatchObject({ titleY: 0.47, lowerY: 0.79, framesWithText: 5, frames: 5 });
    const p = proposeTemplateParams("day-breakdown", DEFAULT_TEMPLATE_PARAMS["day-breakdown"], m);
    expect(p).toMatchObject({ hookS: 3.5, outroS: 3.8, titleY: 0.47, labelY: 0.79 });
    expect(p.lengthS).toEqual([35.3, 42]);
    expect(p.shotS[0]).toBeGreaterThanOrEqual(6.5);
    expect(p.shotS[1]).toBeLessThanOrEqual(7.4);
  });

  it("everything stays inside the bounds whatever the examples say; gym edit's cap never drops", () => {
    const wild = templateMeasurement([ex([0.1, 0.1, 0.1]), ex([300])]);
    for (const t of ["gym-edit", "day-breakdown", "split-breakdown", "talking"] as const) {
      const p = proposeTemplateParams(t, DEFAULT_TEMPLATE_PARAMS[t], wild) as Record<string, number | number[]>;
      for (const [k, [lo, hi]] of Object.entries(TEMPLATE_PARAM_BOUNDS[t] as Record<string, [number, number]>)) {
        for (const v of ([] as number[]).concat(p[k]!)) {
          expect(v, `${t}.${k}`).toBeGreaterThanOrEqual(lo);
          expect(v, `${t}.${k}`).toBeLessThanOrEqual(hi);
        }
      }
    }
    expect(proposeTemplateParams("gym-edit", DEFAULT_TEMPLATE_PARAMS["gym-edit"], templateMeasurement([ex([9]), ex([11])]))).toMatchObject({ lengthS: [9, 11], capS: 20 });
    expect(proposeTemplateParams("talking", DEFAULT_TEMPLATE_PARAMS.talking, wild)).toEqual(DEFAULT_TEMPLATE_PARAMS.talking);
  });

  it("text frames: 0.5 s in (the title), then the middle of each shot, at most 8", () => {
    expect(textFrameTimes(ex([2, 4, 4]))).toEqual([0.5, 4, 8]);
    expect(textFrameTimes(ex(Array(20).fill(1.5)))).toHaveLength(8);
  });
});

describe.skipIf(!HAS_FFMPEG)("template learning on generated examples (ffmpeg)", () => {
  const dir = mkdtempSync(join(tmpdir(), "autopilot-tlearn-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("a generated split-breakdown-like example: its cuts are found and the flashes follow them", async () => {
    const lens = [1.3, 1.3, 1.5, 1.6, 1.4, 1.5, 1.6, 1.5];
    // Dark and bright in turn, so every cut is a clear scene change.
    const colours = ["black", "white", "0x200000", "0xe0ffe0", "0x000020", "0xffffd0", "0x101010", "0xf0f0f0"];
    const p = join(dir, "split-example.mp4");
    const r = await runChecked(
      "ffmpeg",
      [
        "-v", "error", "-y",
        ...colours.flatMap((col, i) => ["-f", "lavfi", "-i", `color=c=${col}:s=360x640:r=30:d=${lens[i]}`]),
        "-f", "lavfi", "-i", `sine=f=330:d=${lens.reduce((a, b) => a + b, 0)}:sample_rate=48000,volume=0.6`,
        "-filter_complex", `${colours.map((_, i) => `[${i}:v]`).join("")}concat=n=${colours.length}:v=1[v]`,
        "-map", "[v]", "-map", `${colours.length}:a`, "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", p,
      ], // prettier-ignore
      { timeoutMs: 60_000 },
    );
    expect(r.code).toBe(0);
    const m = await measureExample(p);
    expect(m.cuts.length).toBe(colours.length - 1);
    const prop = proposeTemplateParams("split-breakdown", DEFAULT_TEMPLATE_PARAMS["split-breakdown"], templateMeasurement([m]));
    expect(prop.hookShotS).toBeCloseTo(1.3, 1);
    expect(prop.flashS[0]).toBeGreaterThanOrEqual(1.3);
    expect(prop.flashS[1]).toBeLessThanOrEqual(1.65);
    expect(prop.lastS).toBeCloseTo(1.5, 1);
  }, 60_000);
});
