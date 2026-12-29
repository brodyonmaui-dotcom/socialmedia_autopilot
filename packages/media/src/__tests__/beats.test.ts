import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { analyzeSoundBeats, asBeatGrid, BEAT_SR, beatDecodeArgs, detectBeats, pcmFromS16le } from "../beats.js";
import { runChecked } from "../exec.js";
import { HAS_FFMPEG } from "./ffmpeg-available.js";

/** A click track in memory: 15 ms 1.5 kHz bursts every 60/bpm s from `offset`, plus a little noise. */
function clickTrack(bpm: number, offset: number, seconds = 30, sr = BEAT_SR): Float32Array {
  const out = new Float32Array(Math.round(seconds * sr));
  const period = 60 / bpm;
  let seed = 7;
  const noise = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff - 0.5) * 0.02;
  for (let i = 0; i < out.length; i++) {
    const t = i / sr;
    const ph = t >= offset ? (t - offset) % period : Infinity;
    out[i] = (ph < 0.015 ? 0.8 * Math.sin(2 * Math.PI * 1500 * t) : 0) + noise();
  }
  return out;
}

/** Each detected beat's distance to the nearest true click (s). */
function beatErrors(beats: number[], bpm: number, offset: number, from = 1, to = 28): number[] {
  const p = 60 / bpm;
  return beats.filter((b) => b > from && b < to).map((b) => Math.abs(b - (offset + Math.round((b - offset) / p) * p)));
}

describe("beats (pure, synthetic click tracks)", () => {
  for (const [bpm, offset] of [
    [70, 0.3],
    [96, 0.12],
    [120, 0],
    [128, 0.45],
    [150, 0.2],
    [174, 0.05],
  ] as const) {
    it(`${bpm} BPM: tempo within 1 BPM, every beat within 30 ms`, () => {
      const g = detectBeats(clickTrack(bpm, offset));
      expect(Math.abs(g.bpm - bpm)).toBeLessThanOrEqual(1);
      const errs = beatErrors(g.beats, bpm, offset);
      expect(errs.length).toBeGreaterThan(Math.floor((27 * bpm) / 60) - 2); // no beat missing on the grid
      expect(Math.max(...errs)).toBeLessThan(0.03);
      expect(g.confidence).toBeGreaterThan(0.5);
    });
  }

  it("a dotted rhythm over a bar that repeats: the bar's beat, not the dots", () => {
    // Loud hits on every third eighth (84.4 a minute), a soft drum on each beat (126.6), another tone on the first of a bar.
    const eighth = 60 / 126.6 / 2;
    const out = new Float32Array(28 * BEAT_SR);
    const hit = (at: number, hz: number, amp: number) => {
      const from = Math.round(at * BEAT_SR);
      for (let i = 0; i < 0.03 * BEAT_SR && from + i < out.length; i++) out[from + i]! += amp * Math.exp(-i / 200) * Math.sin((2 * Math.PI * hz * i) / BEAT_SR);
    };
    for (let e = 0; e * eighth < 28; e++) {
      const inTwoBars = e % 16;
      if ([0, 3, 6, 9, 12].includes(inTwoBars)) hit(e * eighth, 1500, 0.5); // 3+3+3+3+4: starts over every two bars
      if (e % 2 === 0) hit(e * eighth, 5000, 0.12);
      if (e % 8 === 0) hit(e * eighth, 200, 0.4);
    }
    expect(Math.abs(detectBeats(out).bpm - 126.6)).toBeLessThanOrEqual(1);
  });

  it("a grid kept by the older finder is measured again", () => {
    expect(asBeatGrid({ v: 1, bpm: 84.4, beats: [0.1, 0.8], confidence: 0.8 })).toBeNull();
  });

  it("silence and noise give no beats; a short sound gives none", () => {
    expect(detectBeats(new Float32Array(BEAT_SR * 10))).toMatchObject({ bpm: 0, beats: [], confidence: 0 });
    expect(detectBeats(clickTrack(120, 0, 2)).beats).toEqual([]);
  });

  it("the grid extends to the sound's full length; cached grids round-trip", () => {
    const g = detectBeats(clickTrack(120, 0.25, 20), BEAT_SR, 45);
    expect(g.beats[g.beats.length - 1]).toBeGreaterThan(44.4);
    expect(asBeatGrid(JSON.parse(JSON.stringify(g)))).toEqual(g);
    expect(asBeatGrid({ ...g, beats: ["x"] })).toBeNull();
  });

  it("decodes s16le little-endian and asks ffmpeg for mono 22050 Hz", () => {
    expect([...pcmFromS16le(new Uint8Array([0x00, 0x40, 0x00, 0xc0]))]).toEqual([0.5, -0.5]);
    const a = beatDecodeArgs("/t/s.mp3", 180);
    expect(a.join(" ")).toContain("-t 180 -i /t/s.mp3 -vn -sn -dn -ac 1 -ar 22050 -f s16le -");
  });
});

describe.skipIf(!HAS_FFMPEG)("beats (ffmpeg decode of an encoded click track)", () => {
  const dir = mkdtempSync(join(tmpdir(), "autopilot-beats-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("a 128 BPM AAC click track: tempo within 1 BPM, beats within 30 ms", async () => {
    const f = join(dir, "click.m4a");
    const p = 60 / 128;
    const r = await runChecked("ffmpeg", [
      "-v", "error", "-y", "-f", "lavfi",
      "-i", `aevalsrc='if(gte(t,0.4)*lt(mod(t-0.4,${p}),0.015),0.8*sin(2*PI*1500*t),0)':s=44100:d=25`,
      "-c:a", "aac", f,
    ]); // prettier-ignore
    expect(r.code).toBe(0);
    const g = await analyzeSoundBeats(f, { durationS: 25 });
    expect(Math.abs(g.bpm - 128)).toBeLessThanOrEqual(1);
    expect(Math.max(...beatErrors(g.beats, 128, 0.4, 1, 23))).toBeLessThan(0.03);
  }, 60_000);
});
