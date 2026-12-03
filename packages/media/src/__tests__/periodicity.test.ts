import { describe, expect, it } from "vitest";
import { seededRandom } from "../edit-hooks.js";
import { autocorrelation, classifyMotion, detrend, periodicityProfile, periodicityScore, REP_PERIODICITY_MIN, trueRuns } from "../periodicity.js";

const FPS = 10;
const gauss = (r: () => number) => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
/** A noisy sine at 10 fps (a set of reps: the motion rises and falls every period). */
const sine = (n: number, periodS: number, seed: number, noise = 1) => {
  const r = seededRandom(seed);
  const ph = r() * 6;
  return Array.from({ length: n }, (_, i) => 5 + 3 * Math.sin((2 * Math.PI * i) / FPS / periodS + ph) + noise * gauss(r));
};
/** A random walk (walking around, panning: the frame keeps changing, with no rhythm). */
const walk = (n: number, seed: number) => {
  const r = seededRandom(seed);
  let v = 8;
  return Array.from({ length: n }, () => (v += gauss(r)));
};
const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.floor(p * (xs.length - 1))]!;

describe("periodicity (synthetic signals)", () => {
  it("a sine's autocorrelation peaks at its period; detrend removes a straight line", () => {
    const x = Array.from({ length: 60 }, (_, i) => Math.sin((2 * Math.PI * i) / 15));
    const r = autocorrelation(x, 20);
    expect(r[0]).toBe(1);
    expect(r[15]).toBeGreaterThan(0.99);
    expect(r[7]).toBeLessThan(-0.9);
    expect(detrend([1, 2, 3, 4, 5]).every((v) => Math.abs(v) < 1e-9)).toBe(true);
    expect(periodicityScore(x, FPS)).toEqual({ score: expect.any(Number), periodS: 1.5 });
    expect(periodicityScore(x, FPS).score).toBeGreaterThan(0.95);
  });

  it("noisy sines with periods in the band score high; random walks score low (200 seeds each)", () => {
    const sines: number[] = [];
    const walks: number[] = [];
    for (let s = 1; s <= 200; s++) {
      const period = 0.9 + (s % 18) / 10; // 0.9 … 2.6 s: three periods fit an 8 s window
      sines.push(periodicityScore(sine(80, period, s), FPS).score);
      walks.push(periodicityScore(walk(80, 1000 + s), FPS).score);
    }
    expect(pct(sines, 0.05)).toBeGreaterThan(0.65);
    expect(pct(sines, 0.5)).toBeGreaterThan(0.75);
    expect(pct(walks, 0.5)).toBeLessThan(0.1);
    expect(pct(walks, 0.95)).toBeLessThan(0.35);
    expect(walks.filter((w) => w >= REP_PERIODICITY_MIN).length).toBeLessThanOrEqual(2);
    expect(sines.filter((w) => w >= REP_PERIODICITY_MIN).length).toBeGreaterThanOrEqual(195);
  });

  it("a rhythm faster than the band (footsteps, shake), a still frame and white noise score 0 or close", () => {
    expect(periodicityScore(sine(80, 0.45, 3, 0.3), FPS).score).toBe(0);
    expect(periodicityScore(Array(80).fill(4), FPS)).toEqual({ score: 0, periodS: null });
    const r = seededRandom(9);
    const noise = Array.from({ length: 80 }, () => 3 + gauss(r));
    expect(periodicityScore(noise, FPS).score).toBeLessThan(REP_PERIODICITY_MIN);
    expect(periodicityScore([1, 2, 3], FPS).score).toBe(0);
  });

  it("profile + classes: reps in the middle of a clip are 'rep', the walking around them is 'transition'", () => {
    // 30 s: still 0–4, walking 4–9, reps 9–21 (1.6 s period), walking 21–26, still 26–30.
    const r = seededRandom(4);
    let v = 10;
    const motion = Array.from({ length: 300 }, (_, i) => {
      const t = i / FPS;
      if (t < 4 || t >= 26) return 0.4 + 0.1 * gauss(r);
      if (t < 9 || t >= 21) return Math.max(3, (v += 0.8 * gauss(r)));
      return 4 + 3 * Math.sin((2 * Math.PI * t) / 1.6) + 0.5 * gauss(r);
    });
    const prof = periodicityProfile(motion, FPS);
    expect(prof).toHaveLength(300);
    const c = classifyMotion(motion, FPS, { minRepWindowS: 2 });
    const reps = trueRuns(c.rep).map(([a, b]) => [a / FPS, b / FPS]);
    expect(reps.length).toBeGreaterThanOrEqual(1);
    for (const [a, b] of reps) {
      expect(a).toBeGreaterThanOrEqual(7.5);
      expect(b).toBeLessThanOrEqual(22.5);
    }
    // Most of the set is found.
    expect(c.rep.slice(110, 190).filter(Boolean).length).toBeGreaterThan(60);
    // The still parts are neither; most of the walking is a transition.
    expect(c.rep.slice(0, 40).some(Boolean)).toBe(false);
    expect(c.transition.slice(0, 30).some(Boolean)).toBe(false); // the 1 s motion level and the 0.5 s margin reach ahead
    expect(c.transition.slice(40, 75).filter(Boolean).length).toBeGreaterThan(20);
    expect(c.transition.slice(120, 180).some(Boolean)).toBe(false);
  });

  it("a short set between rests is found; minRepWindowS drops rep stretches shorter than it", () => {
    // rest 6 s · a 12 s set · rest 6 s · a 5.5 s set · rest 6 s
    const rest = () => Array(60).fill(0.3);
    const motion = [...rest(), ...sine(120, 1.4, 5, 0.3), ...rest(), ...sine(55, 1.2, 6, 0.3), ...rest()];
    const runs = (min: number) => trueRuns(classifyMotion(motion, FPS, { minRepWindowS: min }).rep).map(([a, b]) => [a / FPS, b / FPS]);
    const two = runs(2);
    expect(two).toHaveLength(2);
    expect(two[0]![0]).toBeGreaterThanOrEqual(5.5);
    expect(two[0]![1]).toBeLessThanOrEqual(18.5);
    expect(two[1]![0]).toBeGreaterThanOrEqual(23.5);
    expect(two[1]![1]).toBeLessThanOrEqual(30);
    expect(runs(6)).toHaveLength(1);
  });
});
