import { describe, expect, it } from "vitest";
import { clampStyle, DEFAULT_STYLES, parseStyle, styleDiff, styleKey, styleOrDefault, type EditStyle } from "../style.js";

const W = DEFAULT_STYLES.workout;
const bad = (v: unknown) => {
  const r = parseStyle(v);
  return r.ok ? null : r.error;
};

describe("EditStyle defaults (docs/design/F27.md)", () => {
  it("workout: 15–30 s, 1.0–2.2 s shots, beat-cut, action, ≤ 8 clips, clip sound 0.15", () => {
    expect(W).toMatchObject({ type: "workout", lengthS: [15, 30], shotS: [1, 2.2], beatSync: true, pick: "action", maxClips: 8, originalVolume: 0.15, speed: 1 });
  });
  it("physique: 6–12 s, 3–6 s shots, steady, ≤ 3 clips, 1× speed (0.75 off by default), clip sound 0", () => {
    expect(DEFAULT_STYLES.physique).toMatchObject({ type: "physique", lengthS: [6, 12], shotS: [3, 6], beatSync: false, pick: "steady", maxClips: 3, speed: 1, originalVolume: 0 });
  });
  it("both defaults pass parseStyle unchanged", () => {
    for (const s of Object.values(DEFAULT_STYLES)) expect(parseStyle(s)).toEqual({ ok: true, style: s });
  });
  it("stored under style.<type>", () => {
    expect(styleKey("workout")).toBe("style.workout");
    expect(styleKey("physique")).toBe("style.physique");
  });
});

describe("parseStyle", () => {
  it("accepts JSON text and normalises sound ids and numbers", () => {
    const s = { ...W, music: { mode: "library", soundId: "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA", volume: 0.33333 } };
    const r = parseStyle(JSON.stringify(s));
    expect(r.ok && r.style.music).toEqual({ mode: "library", soundId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", volume: 0.333 });
  });
  it("refuses every out-of-bounds value in plain words", () => {
    expect(bad({ ...W, lengthS: [4, 30] })).toMatch(/Length must be between 5 and 60/);
    expect(bad({ ...W, lengthS: [20, 10] })).toMatch(/Length/);
    expect(bad({ ...W, shotS: [0.3, 2] })).toMatch(/Shot length/);
    expect(bad({ ...W, shotS: [1, 6.5] })).toMatch(/Shot length/);
    expect(bad({ ...W, maxClips: 13 })).toMatch(/Clips per edit/);
    expect(bad({ ...W, maxClips: 2.5 })).toMatch(/Clips per edit/);
    expect(bad({ ...W, speed: 2 })).toMatch(/Speed/);
    expect(bad({ ...W, originalVolume: 1.6 })).toMatch(/Volumes/);
    expect(bad({ ...W, music: { mode: "library", soundId: "nope", volume: 1 } })).toMatch(/sound/);
    expect(bad({ ...W, music: { mode: "spotify" } })).toBeTruthy();
    expect(bad({ ...W, hookText: { on: true, position: "bottom", durationS: 2 } })).toBeTruthy();
    expect(bad({ ...W, hookText: { on: true, position: "top", durationS: 20 } })).toMatch(/Hook text/);
    expect(bad({ ...W, v: 2 })).toBeTruthy();
    expect(bad("{nope")).toMatch(/couldn't be read/);
    expect(bad(null)).toBeTruthy();
  });
  it("in-app and none music modes carry nothing else", () => {
    const r = parseStyle({ ...W, music: { mode: "in-app", volume: 3 } });
    expect(r.ok && r.style.music).toEqual({ mode: "in-app" });
  });
});

describe("styleOrDefault / clampStyle / styleDiff", () => {
  it("absent, invalid or other-type values fall back to the default", () => {
    expect(styleOrDefault("workout", undefined)).toEqual(W);
    expect(styleOrDefault("workout", { nope: 1 })).toEqual(W);
    expect(styleOrDefault("workout", DEFAULT_STYLES.physique)).toEqual(W);
    const mine: EditStyle = { ...W, maxClips: 5 };
    expect(styleOrDefault("workout", mine)).toEqual(mine);
  });
  it("clampStyle forces every bound and always passes parseStyle", () => {
    const c = clampStyle({ type: "physique", lengthS: [70, 2], shotS: [0.1, 9], maxClips: 40, originalVolume: 3, speed: 2 as never });
    expect(c).toMatchObject({ lengthS: [5, 60], shotS: [0.4, 6], maxClips: 12, originalVolume: 1.5, speed: 1, pick: "steady" });
    expect(parseStyle(c).ok).toBe(true);
  });
  it("styleDiff lists changed settings in plain words", () => {
    const b: EditStyle = { ...W, shotS: [0.6, 1.2], music: { mode: "in-app" } };
    const d = styleDiff(W, b);
    expect(d.map((x) => x.field)).toEqual(["shotS", "music"]);
    expect(d[0]).toMatchObject({ label: "Shot length", from: "1–2.2 s", to: "0.6–1.2 s" });
    expect(d[1]!.to).toBe("Add sound in TikTok instead");
    expect(styleDiff(W, W)).toEqual([]);
  });
});
