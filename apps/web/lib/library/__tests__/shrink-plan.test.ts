import { describe, expect, it } from "vitest";
import { parseSmall, shrinkPlan, shrunkIsWhole, smallFor, withSmall, worthGoingOn, type VideoFacts } from "../shrink/plan.js";

const take = (o: Partial<VideoFacts> = {}): VideoFacts => ({ size: 1_200_000_000, durationS: 210, width: 2160, height: 3840, fps: 30, hdr: false, canDecode: true, hasAudio: true, audioCopies: true, ...o });

describe("shrinkPlan", () => {
  it("makes a long 4K take 1080p, a quarter of the size or less", () => {
    const p = shrinkPlan(take(), "raw");
    expect(p).toMatchObject({ go: true, width: 1080, height: 1920, fps: null });
    if (p.go) expect(p.estBytes).toBeLessThan(300_000_000);
  });
  it("keeps the shape of a wide video", () => {
    expect(shrinkPlan(take({ width: 3840, height: 2160 }), "raw")).toMatchObject({ go: true, width: 1920, height: 1080 });
  });
  it("brings 60 a second down to 30 for footage only", () => {
    expect(shrinkPlan(take({ fps: 59.94 }), "raw")).toMatchObject({ go: true, fps: 30 });
    expect(shrinkPlan(take({ fps: 59.94 }), "final")).toMatchObject({ go: true, fps: null });
  });
  it("never enlarges", () => {
    expect(shrinkPlan(take({ width: 720, height: 1280 }), "raw")).toMatchObject({ go: true, width: 720, height: 1280 });
  });
  it.each([
    ["a small file", { size: 40_000_000 }, "raw", "small"],
    ["a video this browser can't read", { canDecode: false }, "raw", "codec"],
    ["HDR", { hdr: true }, "raw", "hdr"],
    ["sound that can't go over as it is", { audioCopies: false }, "raw", "sound"],
    ["one that's lean already", { size: 330_000_000, width: 1080, height: 1920 }, "raw", "saves too little"],
    ["a finished 1080p video, posted as it is", { width: 1080, height: 1920 }, "final", "finished"],
    ["a file without a length", { durationS: 0 }, "raw", "unreadable"],
  ] as const)("sends the original of %s", (_n, o, role, why) => {
    expect(shrinkPlan(take(o), role)).toEqual({ go: false, why });
  });
});

describe("worthGoingOn", () => {
  const o = { size: 1_200_000_000, estBytes: 270_000_000 };
  it("gives the phone a fair start", () => expect(worthGoingOn({ ...o, elapsedMs: 5000, progress: 0.001, uploadBps: 50e6 })).toBe(true));
  it("goes on while it saves more than it costs", () => expect(worthGoingOn({ ...o, elapsedMs: 15_000, progress: 0.15, uploadBps: null })).toBe(true));
  it("stops on a slow phone with a fast connection", () => expect(worthGoingOn({ ...o, elapsedMs: 15_000, progress: 0.05, uploadBps: 12e6 })).toBe(false));
  it("stops when nothing came of it", () => expect(worthGoingOn({ ...o, elapsedMs: 15_000, progress: 0, uploadBps: null })).toBe(false));
});

describe("shrunkIsWhole", () => {
  const plan = { width: 1080, height: 1920 };
  const after = { durationS: 210, width: 1080, height: 1920, hasAudio: true, size: 270_000_000 };
  it("takes the whole video", () => expect(shrunkIsWhole(take(), after, plan)).toBe(true));
  it.each([{ durationS: 180 }, { hasAudio: false }, { width: 1920, height: 1080 }, { size: 0 }, { size: 1_300_000_000 }])("refuses %o", (o) => expect(shrunkIsWhole(take(), { ...after, ...o }, plan)).toBe(false));
});

describe("what the device remembers", () => {
  it("finds the smaller copy's size by the original, newest last", () => {
    const all = withSmall(withSmall([], { name: "a.mov", from: 10, size: 4, at: 1 }), { name: "a.mov", from: 10, size: 5, at: 2 });
    expect(all).toHaveLength(1);
    expect(smallFor(parseSmall(JSON.stringify(all)), { name: "a.mov", size: 10 })?.size).toBe(5);
    expect(smallFor(all, { name: "a.mov", size: 11 })).toBeUndefined();
  });
  it("shrugs at garbage", () => {
    expect(parseSmall("{")).toEqual([]);
    expect(parseSmall('[{"name":1},null]')).toEqual([]);
    expect(parseSmall(null)).toEqual([]);
  });
});
