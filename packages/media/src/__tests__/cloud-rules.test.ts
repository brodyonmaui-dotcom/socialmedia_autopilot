import { describe, expect, it } from "vitest";
import { checkCloudEdit, hashtagProblem, mentionsWeight, mixVolumes, readTimeS, type CloudEditPlan } from "../cloud-rules.js";
import { parseBench, parseHide } from "../cloud-edits.js";
import type { Edl, EdlText } from "../edl.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const text = (t: string, startS: number, endS: number, over: Partial<EdlText> = {}): EdlText => ({ text: t, startS, endS, position: "center", style: "bold", bg: "shadow", font: "clean", y: 0.3, ...over });
const said = (t: string, startS: number, endS: number, over: Partial<EdlText> = {}) => text(t, startS, endS, { font: "classic", ...over });
const edl = (over: Partial<Edl> = {}): Edl => ({ v: 1, fit: "fill", clips: [{ mediaId: id(1), inS: 2, outS: 12, speed: 1 }], texts: [], sound: null, originalVolume: 1, coverS: 2, ...over });
const day = (over: Partial<Edl> = {}): CloudEditPlan => ({
  template: "day-breakdown",
  videoType: "workout",
  edl: edl({
    clips: [1, 2, 3, 4].map((n) => ({ mediaId: id(n), inS: 0, outS: 6, speed: 1 as const })),
    texts: [text("Push day", 0, 3), text("Bench press\n4 x 8", 6.2, 11, { y: 0.36 })],
    ...over,
  }),
});
const errs = (p: CloudEditPlan, d?: Map<string, number>) => checkCloudEdit(p, d).errors.join("\n");

describe("checkCloudEdit", () => {
  it("passes a clean edit of each kind", () => {
    expect(errs({ template: "gym-edit", videoType: "workout", edl: edl() })).toBe("");
    expect(errs(day())).toBe("");
    expect(errs({ template: "talking", videoType: "yap", edl: edl({ audio: "voice", clips: [{ mediaId: id(1), inS: 1, outS: 9, speed: 1 }, { mediaId: id(1), inS: 10.5, outS: 20, speed: 1 }] }) })).toBe("");
  });
  it("length, cut count and the shortest cut per format", () => {
    expect(errs({ template: "gym-edit", videoType: "workout", edl: edl({ clips: [{ mediaId: id(1), inS: 0, outS: 40, speed: 1 }] }) })).toMatch(/7 to 20 s/);
    expect(errs(day({ clips: [1, 2, 3, 4, 5].map((n) => ({ mediaId: id(n), inS: 0, outS: n === 5 ? 1 : 6, speed: 1 })) }))).toMatch(/shortest here is 2 s/);
  });
  it("a video he asked for may run longer and take more cuts, and words go where he wants them", () => {
    const long: CloudEditPlan = { template: "gym-edit", videoType: "workout", edl: edl({ clips: [1, 2, 3].map((n) => ({ mediaId: id(n), inS: 0, outS: 10, speed: 1 as const })), texts: [text("one more", 5, 9)] }) };
    expect(errs(long)).toMatch(/7 to 20 s.*\n.*1 to 2 cuts.*\n.*pops up at 5 s/);
    const asked = checkCloudEdit(long, undefined, { asked: true });
    expect(asked.errors).toEqual([]);
    expect(asked.warnings.join()).toMatch(/pops up at 5 s/);
    expect(checkCloudEdit({ ...long, edl: edl({ clips: [{ mediaId: id(1), inS: 0, outS: 70, speed: 1 }] }) }, undefined, { asked: true }).errors.join()).toMatch(/7 to 60 s/);
  });
  it("one finished log is enough for a day breakdown when he asks, never on our own", () => {
    const log = day({ clips: [0, 6, 12, 18].map((n) => ({ mediaId: id(1), inS: n, outS: n + 6, speed: 1 as const })) });
    expect(errs(log)).toMatch(/3 different clips/);
    expect(checkCloudEdit(log, undefined, { asked: true }).errors).toEqual([]);
  });
  it("a typed text has to stand a moment once it's all there", () => {
    const typed = (endS: number) => errs(day({ texts: [text("Push day", 0, 3), text("incline triceps extensions", 6.2, endS, { y: 0.36, reveal: "type" })] }));
    expect(typed(8.2)).toMatch(/still being typed at 7\.7/);
    expect(typed(11)).toBe("");
  });
  it("a joke in two parts he asked for: the second line comes with the cut; without his asking it stays one text", () => {
    const joke = (second: number): CloudEditPlan => ({
      template: "gym-edit",
      videoType: "workout",
      edl: edl({ clips: [{ mediaId: id(1), inS: 1, outS: 4, speed: 1 }, { mediaId: id(1), inS: 60, outS: 69, speed: 1 }], texts: [text("let’s skip today", 0, 3), text("two minutes later:", second, second + 4)] }),
    });
    expect(checkCloudEdit(joke(3), undefined, { asked: true })).toMatchObject({ errors: [], warnings: expect.not.arrayContaining([expect.stringMatching(/pops up/)]) });
    expect(checkCloudEdit(joke(5), undefined, { asked: true }).warnings.join()).toMatch(/pops up at 5 s/);
    expect(errs(joke(3))).toMatch(/at most 1 text/);
  });
  it("gym edit: words from the first frame and centered, or none", () => {
    const line = (startS: number, over: Partial<EdlText> = {}) => errs({ template: "gym-edit", videoType: "workout", edl: edl({ texts: [text("lost count at six", startS, startS + 3, over)] }) });
    expect(line(0)).toBe("");
    expect(line(4)).toMatch(/pops up at 4 s/);
    expect(line(0, { x: 0.4 })).toMatch(/off center/);
    expect(errs(day({ texts: [text("Push day", 0, 3), text("Bench press", 6.2, 11, { x: 0.4 })] }))).toBe(""); // labels in a breakdown come and go
  });
  it("captions end in three to five hashtags", () => {
    expect(hashtagProblem("Slow last set…\n\n#gym #pullday #gymbro")).toBeNull();
    expect(hashtagProblem("Slow last set…")).toBe("end it with 3 to 5 hashtags");
    expect(hashtagProblem("Slow last set #gym")).toMatch(/it has 1/);
    expect(hashtagProblem("#gym #pullday #gymbro Slow last set")).toMatch(/not at the end/);
    expect(hashtagProblem("x #a #b #c #d #e #f")).toMatch(/it has 6/);
  });
  it("never the same footage twice, never past the end of a clip, reps and speech at real speed", () => {
    expect(errs(day({ clips: [1, 2, 3, 3].map((n) => ({ mediaId: id(n), inS: 0, outS: 6, speed: 1 })) }))).toMatch(/Cuts 3 and 4 show the same footage/);
    expect(errs(day(), new Map([[id(2), 5]]))).toMatch(/Cut 2 ends at 6 s but the clip is 5 s/);
    expect(errs({ template: "gym-edit", videoType: "workout", edl: edl({ clips: [{ mediaId: id(1), inS: 0, outS: 20, speed: 2 }] }) })).toMatch(/real speed/);
  });
  it("a talking video is one take, in order, with the voice treatment", () => {
    const e = errs({ template: "talking", videoType: "yap", edl: edl({ clips: [{ mediaId: id(1), inS: 10, outS: 20, speed: 1 }, { mediaId: id(2), inS: 1, outS: 9, speed: 1 }] }) });
    expect(e).toMatch(/one take/);
    expect(e).toMatch(/audio to "voice"/);
    expect(errs({ template: "talking", videoType: "yap", edl: edl({ audio: "voice", clips: [{ mediaId: id(1), inS: 10, outS: 20, speed: 1 }, { mediaId: id(1), inS: 1, outS: 9, speed: 1 }] }) })).toMatch(/order it was said/);
    expect(errs({ template: "talking", videoType: "workout", edl: edl({ audio: "voice" }) })).toMatch(/Yap and Trading/);
  });
  it("talking: normal pauses stay in; only a long silence or a whole false start comes out", () => {
    const talk = (...r: Array<[number, number]>) => checkCloudEdit({ template: "talking", videoType: "yap", edl: edl({ audio: "voice", clips: r.map(([inS, outS]) => ({ mediaId: id(1), inS, outS, speed: 1 as const })) }) });
    expect(talk([0, 6], [7, 14]).errors.join()).toMatch(/only 1 s comes out.*normal pauses/);
    expect(talk([0, 6], [7.5, 14]).errors).toEqual([]);
    expect(talk([0, 6], [6, 14]).errors).toEqual([]); // the other speaker comes into frame
    expect(talk([0, 6], [8, 9]).errors.join()).toMatch(/shortest here is 2 s/);
    expect(talk([0, 3], [5, 8], [10, 13], [15, 18]).warnings.join()).toMatch(/3 jumps in 12 s feels chopped/);
    expect(talk([0, 30], [32, 50]).warnings).toEqual([]);
  });
  it("a trading talk may go from his face to the chart take and back, and run longer", () => {
    const cut = (n: number, inS: number, outS: number) => ({ mediaId: id(n), inS, outS, speed: 1 as const });
    const talk = (clips: Edl["clips"], videoType: "yap" | "trading" = "trading") => checkCloudEdit({ template: "talking", videoType, edl: edl({ audio: "voice", clips }) });
    expect(talk([cut(1, 0, 14), cut(2, 3, 63), cut(1, 14.4, 34)]).errors).toEqual([]); // back to the first take: a scene, not a skip
    expect(talk([cut(1, 0, 60), cut(2, 0, 70)]).errors.join()).toMatch(/8 to 120 s/);
    expect(talk([1, 2, 3, 4, 5, 6, 7].map((n) => cut(n, 0, 5))).errors.join()).toMatch(/at most 6 takes/);
    expect(talk([cut(1, 0, 40), cut(1, 50, 104)], "yap").errors.join()).toMatch(/8 to 90 s/);
  });
  it("covers: over a talk only, never a flash, never past the clip, never the same footage twice", () => {
    const cover = (n: number, inS: number, startS: number, endS: number) => ({ mediaId: id(n), inS, startS, endS, fit: "fill" as const });
    const talk = (covers: Edl["covers"], d?: Map<string, number>) => checkCloudEdit({ template: "talking", videoType: "yap", edl: edl({ audio: "voice", clips: [{ mediaId: id(1), inS: 0, outS: 30, speed: 1 }], covers }) }, d);
    expect(talk([cover(2, 0, 4, 9), cover(3, 2, 9, 14)])).toEqual({ errors: [], warnings: [] });
    expect(talk([cover(2, 0, 4, 5)]).errors.join()).toMatch(/up for 1 s; at least 2 s/);
    expect(talk([cover(2, 8, 4, 9)], new Map([[id(2), 10]])).errors.join()).toMatch(/up to 13 s, but that clip is 10 s/);
    expect(talk([cover(2, 0, 4, 9), cover(3, 0, 9.5, 14)]).errors.join()).toMatch(/back for less than a second/);
    expect(talk([cover(2, 0, 4, 9), cover(2, 3, 12, 16)]).errors.join()).toMatch(/Cover 2 shows footage that's already/);
    expect(talk([cover(1, 2, 4, 9)]).errors.join()).toMatch(/Cover 1 shows footage that's already/);
    expect(talk([cover(2, 0, 0, 5)]).warnings.join()).toMatch(/doesn't open on him/);
    expect(talk([cover(2, 0, 2, 29)]).warnings.join()).toMatch(/90% of the video/);
    expect(errs(day({ covers: [cover(9, 0, 1, 4)] }))).toMatch(/Covers are for talking videos/);
  });
  it("a trading edit: his trading clips cut to a sound that carries it; numbers are fine there", () => {
    const sound = { soundId: id(9), offsetS: 0, volume: 1 };
    const trade = (over: Partial<Edl> = {}, videoType: "trading" | "workout" = "trading") => errs({ template: "montage", videoType, edl: edl({ clips: [{ mediaId: id(1), inS: 0, outS: 14, speed: 1 }, { mediaId: id(2), inS: 3, outS: 4, speed: 1 }, { mediaId: id(3), inS: 0, outS: 3, speed: 1 }], sound, originalVolume: 0.05, ...over }) });
    expect(trade()).toBe("");
    expect(trade({ texts: [text("down 225 by noon", 0, 3, { y: 0.6 })] })).toBe("");
    expect(trade({ sound: null })).toMatch(/cut to a sound/);
    expect(trade({ originalVolume: 0.5 })).toMatch(/sound carries a trading edit/);
    expect(trade({}, "workout")).toMatch(/for Trading clips/);
  });
  it("captions: only on talking videos, clear of the buttons and of the other words", () => {
    const words: Array<[string, number, number]> = [["you", 0.2, 0.4], ["obviously", 0.4, 0.9]];
    const talk = (over: Partial<Edl>) => errs({ template: "talking", videoType: "yap", edl: edl({ audio: "voice", captions: { words }, ...over }) });
    expect(talk({ texts: [said("you can't kill a belief", 0, 3, { y: 0.2 })] })).toBe("");
    expect(talk({ texts: [said("you can't kill a belief", 0, 3, { y: 0.72 })] })).toMatch(/on top of the captions/);
    expect(talk({ captions: { words, y: 0.85 } })).toMatch(/under the app's buttons/);
    expect(errs(day({ captions: { words } }))).toMatch(/for talking videos/);
  });
  it("one look: his font, white text, no shouting, readable, clear of the buttons, never overlapping", () => {
    const bad = (t: EdlText) => errs(day({ texts: [text("Push day", 0, 3, { y: 0.3 }), t] }));
    expect(bad(text("Bench", 6, 9, { font: "neon" }))).toMatch(/font here is always clean/);
    expect(bad(text("Bench", 6, 9, { font: undefined }))).toMatch(/font here is always clean/);
    expect(bad(text("Bench", 6, 9, { color: "#FFD60A" }))).toMatch(/white/);
    expect(bad(text("BENCH PRESS", 6, 9))).toMatch(/all-caps/);
    expect(bad(text("New PR!", 6, 9))).toMatch(/exclamation/);
    expect(bad(text("one two three four five six seven eight", 6, 7))).toMatch(/needs 2.8 s to read/);
    expect(bad(text("Bench", 6, 9, { y: 0.95 }))).toMatch(/under the app's buttons/);
    expect(bad(text("Bench", 1, 4, { y: 0.31 }))).toMatch(/overlap/);
    expect(errs(day({ texts: [text("Push day", 2, 5)] }))).toMatch(/title on the first frame/);
  });
  it("gym videos: words in the upper half, never at waist height; talking videos may go lower", () => {
    const at = (y: number) => errs(day({ texts: [text("Push day", 0, 3), text("Bench to failure", 6.2, 9, { y })] }));
    expect(at(0.3)).toBe("");
    expect(at(0.45)).toBe("");
    expect(at(0.62)).toMatch(/hangs at waist height.*upper half/);
    expect(errs({ template: "talking", videoType: "yap", edl: edl({ audio: "voice", texts: [said("say it", 0, 3, { y: 0.7 })] }) })).toBe("");
  });
  it("never the weight on the bar; reps, days and years are fine", () => {
    for (const t of ["Bench, 225", "225 on bench", "100 kg x 5", "45lb plates", "two plates", "3 plates a side", "315 for a double"]) expect(mentionsWeight(t), t).toBe(true);
    for (const t of ["Bench to failure", "4 x 8", "last two reps", "100 reps", "day 120 of this", "300 days in", "in 2026", "15 min", "12-15 reps", "set 3 of 4", "at 10:30"]) expect(mentionsWeight(t), t).toBe(false);
    expect(errs(day({ texts: [text("Push day", 0, 3), text("Bench, 225", 6.2, 9)] }))).toMatch(/never the weight/);
  });
  it("what's hidden in a clip: kept with the edit for a later change; a box that's off is refused, never guessed", () => {
    const ok = { zoom: [0.05, 0, 0.9], blur: [[0, 0.1, 0.2, 0.1]], paint: [[0.5, 0.5, 0.1, 0.05]] };
    expect(parseHide(ok)).toEqual(ok);
    for (const bad of [{}, null, [], { zoom: [0.2, 0, 0.9] }, { zoom: [0, 0, 0.4] }, { blur: [] }, { blur: [[0.9, 0, 0.2, 0.1]] }, { paint: [[0, 0, 0.1]] }, { blurr: [[0, 0, 0.1, 0.1]] }]) expect(parseHide(bad), JSON.stringify(bad)).toBeNull();
    expect(parseBench({ hide: { [id(1)]: ok, [id(2)]: { zoom: [9] }, nope: ok } })).toEqual({ hide: { [id(1)]: ok } });
    expect(parseBench({ hide: "x", gymShare: 0.3 })).toEqual({ gymShare: 0.3 });
  });
  it("the real sound stays in; the song leads in a gym video and stays under the voice in a talking one", () => {
    const song = { soundId: id(9), offsetS: 0, volume: 1 };
    const e = errs(day({ originalVolume: 0, sound: song, coverS: null }));
    expect(e).toMatch(/Keep the real sound/);
    expect(e).toMatch(/audio to "gym"/);
    expect(e).toMatch(/cover frame/);
    expect(errs(day({ originalVolume: 0.15, sound: song, audio: "gym" }))).toBe("");
    expect(errs({ template: "talking", videoType: "yap", edl: edl({ audio: "voice", sound: { ...song, volume: 0.4 } }) })).toMatch(/music is too loud/);
  });
  it("the mix goes by how loud each one really is", () => {
    const db = (v: { gym: number; song: number }, gym: number, song: number) => song + 20 * Math.log10(v.song) - (gym + 20 * Math.log10(v.gym));
    for (const [gym, song] of [[-14, -25.5], [-14, -13], [-30, -13], [-14, -14]] as const) {
      const v = mixVolumes(gym, song);
      expect(db(v, gym, song)).toBeCloseTo(7.36, 1); // 70 to 30
      expect(Math.max(v.gym, v.song)).toBe(1);
    }
    expect(mixVolumes(-14, -14, 0.4).gym).toBeGreaterThan(mixVolumes(-14, -14, 0.3).gym);
    expect(mixVolumes(-Infinity, -14)).toEqual({ gym: 0.05, song: 1 }); // a clip without sound
    expect(mixVolumes(-14, -60).gym).toBe(0.05); // his real sound never leaves
  });
  it("read time grows with the words", () => expect(readTimeS("one two three four")).toBe(1.8));
});
