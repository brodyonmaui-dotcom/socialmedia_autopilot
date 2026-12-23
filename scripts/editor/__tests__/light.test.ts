import { describe, expect, it } from "vitest";
import { gymLook, lightFilter, lightOf, lightProblem, peakOf } from "../light.js";

describe("clip light", () => {
  it("reads the peak in both ranges", () => {
    expect(peakOf(235, false)).toBe(1);
    expect(peakOf(155, false)).toBeCloseTo(0.635, 2);
    expect(peakOf(255, true)).toBe(1);
  });
  it("fixes only clips whose white is far too low, within a limit", () => {
    expect(lightFilter(1)).toBeNull();
    expect(lightFilter(0.8)).toBeNull();
    expect(lightFilter(0)).toBeNull(); // black or unreadable: leave it
    expect(lightFilter(0.635)).toBe("curves=all='0/0 0.635/0.82 1/1'");
    expect(lightFilter(0.2)).toContain("0.450/0.82");
  });
  it("a gym video needs both: a dark picture and highlights that show his muscles", () => {
    // Measured on finished ones: approved, his own, sent back.
    for (const [avg, high] of [[48, 117], [55, 107], [62, 120], [46, 101], [53, 98]] as const) expect(lightProblem({ avg, high })).toBeNull();
    for (const avg of [70, 73, 74]) expect(lightProblem({ avg, high: 130 })).toMatch(/too bright/);
    for (const [avg, high] of [[39, 91], [42, 82]] as const) expect(lightProblem({ avg, high })).toMatch(/muscles don't show/);
    expect(lightProblem({ avg: 40, high: 110 })).toMatch(/too dark/);
    expect(lightProblem({ avg: NaN, high: NaN })).toBeNull();
  });
  it("the look: whatever the footage, the background goes down and the highlights stay up", () => {
    /** A gym: much dark wall around `wall`, a tenth and a bit of skin around `skin`, some lamp. */
    const gym = (wall: number, skin: number) => Float64Array.from({ length: 256 }, (_, v) => 80 * Math.exp(-(((v - wall) / 18) ** 2)) + 22 * Math.exp(-(((v - skin) / 12) ** 2)) + (v > 225 && v <= 235 ? 1 : 0));
    for (const h of [gym(60, 155), gym(45, 105), gym(85, 180), gym(50, 125)]) {
      const look = gymLook(h)!;
      expect(lightProblem(look.expect), JSON.stringify({ was: lightOf(h), now: look.expect })).toBeNull();
      const darker = gymLook(h, "darker")!.expect;
      const brighter = gymLook(h, "brighter")!.expect;
      expect(darker.avg).toBeLessThan(brighter.avg);
      expect(lightProblem(darker)).toBeNull();
      expect(lightProblem(brighter)).toBeNull();
      expect(look.filter).toMatch(/^curves=master='0\.000\/0\.000 .* 1\.000\/0\.950',eq=saturation=0\.\d\d$/);
    }
    // The harder the curve bends, the more colour comes out: skin in a bright gym turned red (2026-12-23).
    const colour = (h: Float64Array) => Number(/saturation=(.+)$/.exec(gymLook(h)!.filter)![1]);
    expect(colour(gym(45, 105))).toBeGreaterThan(0.7);
    expect(colour(gym(110, 185))).toBeLessThan(0.65);
    expect(gymLook(new Float64Array(256))).toBeNull();
  });
  it("a hand-set gamma is capped and works on a normal clip", () => {
    expect(lightFilter(1, 1.3)).toBe("eq=gamma=1.30");
    expect(lightFilter(1, 9)).toBe("eq=gamma=1.80");
    expect(lightFilter(1, 0.85)).toBe("eq=gamma=0.85");
    expect(lightFilter(1, 0.1)).toBe("eq=gamma=0.60");
  });
});
