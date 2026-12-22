import { describe, expect, it } from "vitest";
import { checkCloudEdit, readTimeS, type CloudEditPlan } from "../cloud-rules.js";
import type { Edl, EdlText } from "../edl.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const text = (t: string, startS: number, endS: number, over: Partial<EdlText> = {}): EdlText => ({ text: t, startS, endS, position: "center", style: "bold", bg: "shadow", ...over });
const edl = (over: Partial<Edl> = {}): Edl => ({ v: 1, fit: "fill", clips: [{ mediaId: id(1), inS: 2, outS: 12, speed: 1 }], texts: [], sound: null, originalVolume: 1, coverS: 2, ...over });
const day = (over: Partial<Edl> = {}): CloudEditPlan => ({
  template: "day-breakdown",
  videoType: "workout",
  edl: edl({
    clips: [1, 2, 3, 4].map((n) => ({ mediaId: id(n), inS: 0, outS: 6, speed: 1 as const })),
    texts: [text("Push day", 0, 3), text("Bench press\n4 x 8", 6.2, 11, { y: 0.74 })],
    ...over,
  }),
});
const errs = (p: CloudEditPlan, d?: Map<string, number>) => checkCloudEdit(p, d).errors.join("\n");

describe("checkCloudEdit", () => {
  it("passes a clean edit of each kind", () => {
    expect(errs({ template: "gym-edit", videoType: "workout", edl: edl() })).toBe("");
    expect(errs(day())).toBe("");
    expect(errs({ template: "talking", videoType: "yap", edl: edl({ audio: "voice", clips: [{ mediaId: id(1), inS: 1, outS: 9, speed: 1 }, { mediaId: id(1), inS: 10, outS: 20, speed: 1 }] }) })).toBe("");
  });
  it("length, cut count and the shortest cut per format", () => {
    expect(errs({ template: "gym-edit", videoType: "workout", edl: edl({ clips: [{ mediaId: id(1), inS: 0, outS: 40, speed: 1 }] }) })).toMatch(/7 to 20 s/);
    expect(errs(day({ clips: [1, 2, 3, 4, 5].map((n) => ({ mediaId: id(n), inS: 0, outS: n === 5 ? 1 : 6, speed: 1 })) }))).toMatch(/shortest here is 2 s/);
  });
  it("never the same footage twice, never past the end of a clip, reps and speech at real speed", () => {
    expect(errs(day({ clips: [1, 2, 3, 3].map((n) => ({ mediaId: id(n), inS: 0, outS: 6, speed: 1 })) }))).toMatch(/Cuts 3 and 4 show the same footage/);
    expect(errs(day(), new Map([[id(2), 5]]))).toMatch(/Cut 2 ends at 6 s but the clip is 5 s/);
    expect(errs({ template: "gym-edit", videoType: "workout", edl: edl({ clips: [{ mediaId: id(1), inS: 0, outS: 20, speed: 2 }] }) })).toMatch(/real speed/);
  });
  it("a talking video is one take, in order, with the voice treatment", () => {
    const e = errs({ template: "talking", videoType: "yap", edl: edl({ clips: [{ mediaId: id(1), inS: 10, outS: 20, speed: 1 }, { mediaId: id(2), inS: 1, outS: 9, speed: 1 }] }) });
    expect(e).toMatch(/one take/);
    expect(e).toMatch(/order it was said/);
    expect(e).toMatch(/audio to "voice"/);
    expect(errs({ template: "talking", videoType: "workout", edl: edl({ audio: "voice" }) })).toMatch(/Yap and Trading/);
  });
  it("one look: his font, white text, no shouting, readable, clear of the buttons, never overlapping", () => {
    const bad = (t: EdlText) => errs(day({ texts: [text("Push day", 0, 3, { y: 0.3 }), t] }));
    expect(bad(text("Bench", 6, 9, { font: "neon" }))).toMatch(/font is always classic/);
    expect(bad(text("Bench", 6, 9, { color: "#FFD60A" }))).toMatch(/white/);
    expect(bad(text("BENCH PRESS", 6, 9))).toMatch(/all-caps/);
    expect(bad(text("New PR!", 6, 9))).toMatch(/exclamation/);
    expect(bad(text("one two three four five six seven eight", 6, 7))).toMatch(/needs 2.8 s to read/);
    expect(bad(text("Bench", 6, 9, { y: 0.95 }))).toMatch(/under the app's buttons/);
    expect(bad(text("Bench", 1, 4, { y: 0.31 }))).toMatch(/overlap/);
    expect(errs(day({ texts: [text("Push day", 2, 5)] }))).toMatch(/title on the first frame/);
  });
  it("the real sound stays in, music under it, and a cover is picked", () => {
    const e = errs(day({ originalVolume: 0, sound: { soundId: id(9), offsetS: 0, volume: 1 }, coverS: null }));
    expect(e).toMatch(/Keep the real sound/);
    expect(e).toMatch(/music is too loud/);
    expect(e).toMatch(/cover frame/);
  });
  it("read time grows with the words", () => expect(readTimeS("one two three four")).toBe(1.8));
});
