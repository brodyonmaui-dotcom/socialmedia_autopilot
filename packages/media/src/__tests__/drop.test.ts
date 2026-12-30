import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { BEAT_SR } from "../beats.js";
import { analyzeSoundDrop, asSoundDrop, detectDrop } from "../drop.js";
import { runChecked } from "../exec.js";
import { seededRandom } from "../edit-hooks.js";
import { dropOffset } from "../templates.js";
import { HAS_FFMPEG } from "./ffmpeg-available.js";

/** A synthetic track: a quiet build (noise + a click every 0.5 s), then at `dropS` a loud bass + noise section. */
function track(durationS: number, dropS: number | null, sr = BEAT_SR): Float32Array {
  const r = seededRandom(7);
  const out = new Float32Array(Math.round(durationS * sr));
  for (let i = 0; i < out.length; i++) {
    const t = i / sr;
    const click = t % 0.5 < 0.01 ? 0.3 * Math.sin(2 * Math.PI * 1500 * t) : 0;
    const quiet = 0.04 * (r() * 2 - 1) + click;
    const loud = 0.45 * Math.sin(2 * Math.PI * 55 * t) + 0.15 * (r() * 2 - 1) + click;
    out[i] = dropS != null && t >= dropS ? loud : quiet;
  }
  return out;
}

describe("drop detection (F33, pure)", () => {
  it("finds the energy step of a synthetic track within 0.1 s", () => {
    for (const d of [6, 9.5, 14.2]) {
      const r = detectDrop(track(24, d));
      expect(r.t, String(d)).not.toBeNull();
      expect(Math.abs(r.t! - d), String(d)).toBeLessThanOrEqual(0.1);
      expect(r.stepDb).toBeGreaterThan(10);
    }
  });

  it("no drop in an even track (or one too short to compare)", () => {
    expect(detectDrop(track(20, null))).toEqual({ v: 2, t: null, stepDb: 0 });
    expect(detectDrop(track(2, 1))).toEqual({ v: 2, t: null, stepDb: 0 });
  });

  it("takes the bass coming in over a bigger step in loudness (a voice that starts)", () => {
    const r = seededRandom(3);
    const out = new Float32Array(24 * BEAT_SR);
    for (let i = 0; i < out.length; i++) {
      const t = i / BEAT_SR;
      const voice = t >= 3 ? 0.3 * Math.sin(2 * Math.PI * 600 * t) : 0; // +20 dB, no bass
      const bass = t >= 15 ? 0.5 * Math.sin(2 * Math.PI * 55 * t) : 0; // about +6 dB on top of it
      out[i] = 0.03 * (r() * 2 - 1) + voice + bass;
    }
    const d = detectDrop(out);
    expect(Math.abs(d.t! - 15)).toBeLessThanOrEqual(0.1);
    // Without the bass, the step in loudness is still a drop.
    expect(Math.abs(detectDrop(out.subarray(0, 14 * BEAT_SR)).t! - 3)).toBeLessThanOrEqual(0.1);
  });

  it("the cache shape: only a valid drop reads back", () => {
    expect(asSoundDrop({ v: 2, t: 8.25, stepDb: 9.1 })).toEqual({ v: 2, t: 8.25, stepDb: 9.1 });
    expect(asSoundDrop({ v: 2, t: null, stepDb: 0 })).toEqual({ v: 2, t: null, stepDb: 0 });
    expect(asSoundDrop({ v: 1, t: 1, stepDb: 1 })).toBeNull();
    expect(asSoundDrop({ v: 2, t: -1, stepDb: 1 })).toBeNull();
    expect(asSoundDrop(null)).toBeNull();
  });

  it("the offset puts the drop at 35 % of the edit (never negative, no drop = 0)", () => {
    expect(dropOffset(9, 10)).toBe(5.5);
    expect((9 - dropOffset(9, 10)) / 10).toBeCloseTo(0.35, 6);
    expect(dropOffset(2, 10)).toBe(0); // the drop plays early; never a negative offset or a speed change
    expect(dropOffset(null, 10)).toBe(0);
    expect(dropOffset(5, 0)).toBe(0);
  });
});

describe.skipIf(!HAS_FFMPEG)("drop detection on an encoded sound (ffmpeg)", () => {
  const dir = mkdtempSync(join(tmpdir(), "autopilot-drop-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("decodes and finds the drop of a generated m4a", async () => {
    const p = join(dir, "drop.m4a");
    const r = await runChecked(
      "ffmpeg",
      ["-v", "error", "-y", "-f", "lavfi", "-i", "aevalsrc='if(lt(t,7),0.03*sin(2*PI*440*t),0.6*sin(2*PI*55*t))':s=44100:d=16", "-c:a", "aac", p],
      { timeoutMs: 60_000 },
    );
    expect(r.code).toBe(0);
    const drop = await analyzeSoundDrop(p);
    expect(drop.t).not.toBeNull();
    expect(Math.abs(drop.t! - 7)).toBeLessThanOrEqual(0.15);
  }, 60_000);
});
