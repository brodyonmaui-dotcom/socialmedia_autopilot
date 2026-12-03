import { describe, expect, it } from "vitest";
import { seededRandom } from "../edit-hooks.js";
import { repBoundaries, repCount, repsIn, repStretches } from "../periodicity.js";

/**
 * F33 rep count per clip: the periods in the longest clean rep stretch (periodicity.ts), on synthetic 10 fps motion:
 * still, then N reps (the motion rises and falls once per rep), then walking (high, no rhythm), then still.
 */
const FPS = 10;
const gauss = (r: () => number) => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
function clip(reps: number, periodS: number, seed: number, o: { walkS?: number; restS?: number } = {}) {
  const r = seededRandom(seed);
  const m: number[] = [];
  for (let i = 0; i < (o.restS ?? 2) * FPS; i++) m.push(0.4 + 0.1 * Math.abs(gauss(r)));
  const start = m.length / FPS;
  for (let i = 0; i < Math.round(reps * periodS * FPS); i++) m.push(4 + 3 * Math.sin((2 * Math.PI * i) / FPS / periodS - Math.PI / 2) + 0.3 * gauss(r));
  const end = m.length / FPS;
  let w = 11;
  for (let i = 0; i < (o.walkS ?? 4) * FPS; i++) m.push(Math.max(4, (w += 0.9 * gauss(r) - 0.08 * (w - 11)) + 0.8 * gauss(r)));
  for (let i = 0; i < 2 * FPS; i++) m.push(0.4 + 0.1 * Math.abs(gauss(r)));
  return { m, start, end };
}

describe("rep count (F33)", () => {
  it("counts the reps of a set within one, at several tempos", () => {
    for (const [n, P, seed] of [
      [6, 2, 1],
      [8, 1.6, 2],
      [5, 2.5, 3],
      [10, 1.2, 4],
      [12, 1.5, 5],
    ] as const) {
      const c = clip(n, P, seed);
      const got = repCount(c.m, FPS);
      expect(got, `${n} reps @ ${P}s`).not.toBeNull();
      expect(Math.abs(got! - n), `${n} reps @ ${P}s → ${got}`).toBeLessThanOrEqual(1);
    }
  });

  it("the stretch sits inside the set (never in the walking), with its period", () => {
    const c = clip(7, 2, 9);
    const s = repStretches(c.m, FPS);
    expect(s.length).toBeGreaterThanOrEqual(1);
    const longest = [...s].sort((a, b) => b.b - b.a - (a.b - a.a))[0]!;
    expect(longest.a).toBeGreaterThanOrEqual(c.start - 0.1);
    expect(longest.b).toBeLessThanOrEqual(c.end + 0.1);
    expect(longest.periodS).toBeCloseTo(2, 0);
    expect(longest.effort).toBeGreaterThan(2);
  });

  it("no reps in walking or stillness", () => {
    const r = seededRandom(11);
    let w = 11;
    const walking = Array.from({ length: 200 }, () => Math.max(4, (w += 0.9 * gauss(r) - 0.08 * (w - 11)) + 0.8 * gauss(r)));
    expect(repCount(walking, FPS)).toBeNull();
    expect(repCount(Array(120).fill(0.5), FPS)).toBeNull();
  });

  it("rep boundaries fall where the motion bottoms out, one per period", () => {
    const c = clip(6, 2, 21);
    const b = repBoundaries(c.m, FPS, c.start, c.end, 2);
    expect(b.length).toBeGreaterThanOrEqual(5);
    for (const t of b) {
      const phase = (t - c.start) % 2;
      expect(Math.min(phase, 2 - phase), String(t)).toBeLessThanOrEqual(0.31);
    }
    for (let i = 1; i < b.length; i++) expect(b[i]! - b[i - 1]!).toBeGreaterThanOrEqual(1.2);
    expect(repBoundaries(c.m, FPS, c.start, c.end, null)).toEqual([]);
  });

  it("repsIn adds back the trimmed ends and rounds; unknown period = null", () => {
    expect(repsIn(11, 2)).toBe(6);
    expect(repsIn(5, 1)).toBe(6);
    expect(repsIn(5, null)).toBeNull();
    expect(repsIn(0, 2)).toBeNull();
  });
});
