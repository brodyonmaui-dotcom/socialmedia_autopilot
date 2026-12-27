import { describe, expect, it } from "vitest";
import { apartOf, colorTagsMatch, LOOK_SIDE, looksRight, middleOf, NOT_AT_WORK, parseAtWork, parseSmall, shrinkPlan, shrunkIsWhole, shutDowns, smallFor, tooRisky, withSmall, worthGoingOn, type VideoFacts } from "../shrink/plan.js";

const SDR = { primaries: "bt709", transfer: "bt709" };
const HLG = { primaries: "bt2020", transfer: "hlg" };
const take = (o: Partial<VideoFacts> = {}): VideoFacts => ({
  size: 1_200_000_000,
  durationS: 210,
  width: 2160,
  height: 3840,
  turn: 90,
  fps: 30,
  codec: "hevc",
  hdr: false,
  color: SDR,
  canDecode: true,
  hasAudio: true,
  audioCopies: true,
  ...o,
});

describe("shrinkPlan", () => {
  it("makes a long 4K take 1080p, a quarter of the size or less", () => {
    const p = shrinkPlan(take(), "raw");
    expect(p).toMatchObject({ go: true, way: "drawn", width: 1080, height: 1920, fps: null });
    if (p.go) expect(p.estBytes).toBeLessThan(300_000_000);
  });
  it("takes an iPhone's own 4K HDR straight from the decoder to the encoder, so its colours stay: a talk of 3.5 minutes goes from 1.7 GB to about 160 MB", () => {
    const p = shrinkPlan(take({ size: 1_670_000_000, hdr: true, color: HLG, fps: 59.95 }), "raw", "yap");
    expect(p).toMatchObject({ go: true, way: "straight", width: 1080, height: 1920, fps: 30 });
    if (p.go) expect(p.estBytes / 1e6).toBeCloseTo(163, 0);
  });
  it("gives moving footage more than someone talking, and a finished video the most", () => {
    const rate = (role: "raw" | "final", type: "yap" | "workout") => {
      const p = shrinkPlan(take(), role, type);
      return p.go ? p.bitrate : 0;
    };
    expect(rate("raw", "yap")).toBeLessThan(rate("raw", "workout"));
    expect(rate("raw", "workout")).toBeLessThan(rate("final", "yap"));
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
  const plan = { width: 1080, height: 1920, estBytes: 270_000_000 };
  const after = { durationS: 210, width: 1080, height: 1920, hasAudio: true, size: 270_000_000 };
  it("takes the whole video", () => expect(shrunkIsWhole(take(), after, plan)).toBe(true));
  it.each([{ durationS: 180 }, { hasAudio: false }, { width: 1920, height: 1080 }, { size: 0 }, { size: 9_000_000 }, { size: 1_300_000_000 }])("refuses %o", (o) => expect(shrunkIsWhole(take(), { ...after, ...o }, plan)).toBe(false));
});

describe("does the copy look like the original", () => {
  const picture = (at: (x: number, y: number) => [number, number, number]) => {
    const px = new Uint8ClampedArray(LOOK_SIDE * LOOK_SIDE * 4);
    for (let y = 0; y < LOOK_SIDE; y++) for (let x = 0; x < LOOK_SIDE; x++) px.set([...at(x, y), 255], (y * LOOK_SIDE + x) * 4);
    return px;
  };
  const scene = picture((x, y) => [60 + x / 2, 40 + y / 2, 90]);
  it("the same picture is 0 apart, grain and all; flatter light is more than a copy may be off", () => {
    expect(apartOf(scene, scene)).toBe(0);
    expect(apartOf(scene, picture((x, y) => [60 + x / 2 + (x % 2 ? 9 : -9), 40 + y / 2, 90]))!).toBeLessThan(1);
    expect(apartOf(scene, picture((x, y) => [75 + x / 2, 52 + y / 2, 100]))!).toBeGreaterThan(6);
  });
  it("a turned picture is far apart", () => expect(apartOf(scene, picture((x, y) => [60 + (LOOK_SIDE - x) / 2, 40 + (LOOK_SIDE - y) / 2, 90]))!).toBeGreaterThan(6));
  it("says nothing when the original can't be drawn", () => expect(apartOf(picture(() => [0, 0, 0]), scene)).toBeNull());
  it("goes by the middle one of a few moments", () => {
    expect(middleOf([2, null, 30, 3])).toBe(3);
    expect(middleOf([null])).toBeNull();
  });
  it("reads what the copy says about its colours", () => {
    expect(colorTagsMatch(HLG, HLG)).toBe("same");
    expect(colorTagsMatch(HLG, { primaries: null, transfer: null })).toBe("none");
    expect(colorTagsMatch(HLG, SDR)).toBe("other");
  });
  it.each([
    ["the same light and tags", { tags: "same", apart: 2.5, samples: 3 }, "straight", true],
    ["no tags of its own, the same light", { tags: "none", apart: 2.5, samples: 3 }, "straight", true],
    ["the creator's iPhone: the same light, labelled ordinary colour, the original's pictures along", { tags: "other", apart: 0.362, samples: 3 }, "straight", true],
    ["labelled ordinary colour and nothing along to tell", { tags: "other", apart: 0.362, samples: 0 }, "straight", false],
    ["flatter light", { tags: "same", apart: 11, samples: 3 }, "straight", false],
    ["flatter light under another label", { tags: "other", apart: 11, samples: 3 }, "straight", false],
    ["HDR this browser draws black: the tags decide", { tags: "same", apart: null, samples: 3 }, "straight", true],
    ["HDR this browser draws black, and no tags", { tags: "none", apart: null, samples: 3 }, "straight", false],
    ["HDR this browser draws black under another label", { tags: "other", apart: null, samples: 3 }, "straight", false],
    ["a drawn copy that looks the same", { tags: "other", apart: 3, samples: 0 }, "drawn", true],
    ["a drawn copy that came out black", { tags: "same", apart: null, samples: 0 }, "drawn", false],
  ] as const)("%s", (_n, look, way, ok) => expect(looksRight(look, way)).toBe(ok));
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

describe("a phone that shuts the page down on it", () => {
  const H = 3600_000;
  const t0 = 1_800_000_000_000;
  it("counts only a page that went away without a word, and not one that's still at it in another tab", () => {
    expect(shutDowns(NOT_AT_WORK, t0)).toEqual(NOT_AT_WORK);
    const busy = { at: t0, n: 0, last: 0 };
    expect(shutDowns(busy, t0 + 3000)).toEqual(busy);
    expect(shutDowns(busy, t0 + 20_000)).toEqual({ at: 0, n: 1, last: t0 });
  });
  it("once can be him closing the app; after the second time videos go up as they are, for half a day", () => {
    const once = shutDowns({ at: t0, n: 0, last: 0 }, t0 + 20_000);
    expect(tooRisky(once, t0 + 20_000)).toBe(false);
    const twice = shutDowns({ ...once, at: t0 + 60_000 }, t0 + 90_000);
    expect(tooRisky(twice, t0 + 90_000)).toBe(true);
    expect(tooRisky(twice, t0 + 13 * H)).toBe(false);
    expect(shutDowns({ ...once, at: t0 + 20 * H }, t0 + 21 * H).n).toBe(1); // long ago doesn't add up
  });
  it("reads what this device kept, and nothing else", () => {
    expect(parseAtWork('{"at":5,"n":1,"last":2}')).toEqual({ at: 5, n: 1, last: 2 });
    for (const bad of [null, "", "{", "[]", '{"at":"5","n":1,"last":2}', '{"at":5}']) expect(parseAtWork(bad)).toEqual(NOT_AT_WORK);
  });
});
