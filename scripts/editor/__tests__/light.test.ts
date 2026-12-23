import { describe, expect, it } from "vitest";
import { lightFilter, lightNote, peakOf } from "../light.js";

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
  it("says when a gym video is brighter than he likes, or nearly black", () => {
    expect(lightNote(88)).toMatch(/brighter than he likes \(88/);
    // What he approved (56 to 62) passes, what he sent back on 2026-12-23 (70 to 74) doesn't.
    for (const ok of [56, 57, 62]) expect(lightNote(ok)).toBeNull();
    for (const bright of [70, 73, 74]) expect(lightNote(bright)).toMatch(/brighter than he likes/);
    expect(lightNote(20)).toMatch(/very dark/);
  });
  it("a hand-set gamma is capped and works on a normal clip", () => {
    expect(lightFilter(1, 1.3)).toBe("eq=gamma=1.30");
    expect(lightFilter(1, 9)).toBe("eq=gamma=1.80");
    expect(lightFilter(1, 0.85)).toBe("eq=gamma=0.85");
    expect(lightFilter(1, 0.1)).toBe("eq=gamma=0.60");
  });
});
