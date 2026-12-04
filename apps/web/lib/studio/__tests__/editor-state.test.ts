import { describe, expect, it } from "vitest";
import { EDL_LIMITS } from "@autopilot/media/src/edl.js";
import { activeTexts, clipStart, fmtTime, initialState, LIMITS, locate, nextUid, outputTimeOf, problems, reducer, restore, stateFromEdl, toEdl, totalDuration, type Action, type EditorState } from "../editor-state.js";

const run = (acts: Action[], s: EditorState = initialState()) => acts.reduce(reducer, s);
const three = () =>
  run([
    { type: "addClip", mediaId: "a", name: "A", durationS: 10 },
    { type: "addClip", mediaId: "b", name: "B", durationS: 6 },
    { type: "addClip", mediaId: "c", name: "C", durationS: 4 },
  ]);

describe("clips", () => {
  it("adds, totals, removes", () => {
    const s = three();
    expect(totalDuration(s)).toBe(20);
    expect(totalDuration(reducer(s, { type: "removeClip", uid: s.clips[0]!.uid }))).toBe(10);
  });
  it("caps at the EDL limit (40 clips; auto edits have one piece per shot)", () => {
    let s = initialState();
    for (let i = 0; i < 45; i++) s = reducer(s, { type: "addClip", mediaId: `m${i}`, name: "x", durationS: 5 });
    expect(s.clips).toHaveLength(40);
    expect(LIMITS.maxClips).toBe(EDL_LIMITS.maxClips);
  });
  it("reorders", () => {
    const s = three();
    const moved = reducer(s, { type: "moveClip", uid: s.clips[0]!.uid, to: 2 });
    expect(moved.clips.map((c) => c.mediaId)).toEqual(["b", "c", "a"]);
    expect(reducer(moved, { type: "moveClip", uid: moved.clips[0]!.uid, to: -5 })).toBe(moved);
  });
  it("trims with a minimum length and bounds", () => {
    const s = three();
    const id = s.clips[0]!.uid;
    const t = reducer(s, { type: "trim", uid: id, inS: 2, outS: 8 });
    expect([t.clips[0]!.inS, t.clips[0]!.outS]).toEqual([2, 8]);
    const t2 = reducer(t, { type: "trim", uid: id, inS: 9 });
    expect(t2.clips[0]!.outS - t2.clips[0]!.inS).toBeCloseTo(0.3);
    expect(reducer(s, { type: "trim", uid: id, outS: 99 }).clips[0]!.outS).toBe(10);
  });
  it("speed changes duration", () => {
    const s = three();
    expect(totalDuration(reducer(s, { type: "speed", uid: s.clips[0]!.uid, speed: 2 }))).toBe(15);
    expect(totalDuration(reducer(s, { type: "speed", uid: s.clips[0]!.uid, speed: 0.5 }))).toBe(30);
  });
});

describe("split and mapping", () => {
  it("splits at the playhead without changing the total", () => {
    const s = reducer(three(), { type: "splitAt", t: 4 });
    expect(s.clips.map((c) => [c.inS, c.outS])).toEqual([[0, 4], [4, 10], [0, 6], [0, 4]]);
    expect(new Set(s.clips.map((c) => c.uid)).size).toBe(4);
    expect(totalDuration(s)).toBe(20);
  });
  it("refuses a split too close to an edge", () => {
    const s = three();
    expect(reducer(s, { type: "splitAt", t: 0.1 })).toBe(s);
    expect(reducer(s, { type: "splitAt", t: 10 + 0.1 })).toBe(s);
  });
  it("split honours speed", () => {
    let s = run([{ type: "addClip", mediaId: "a", name: "A", durationS: 10 }]);
    s = reducer(s, { type: "speed", uid: s.clips[0]!.uid, speed: 2 });
    s = reducer(s, { type: "splitAt", t: 2 });
    expect(s.clips[0]!.outS).toBe(4);
    expect(totalDuration(s)).toBe(5);
  });
  it("maps output time to clip + source time and back", () => {
    let s = three();
    s = reducer(s, { type: "trim", uid: s.clips[1]!.uid, inS: 1, outS: 5 });
    s = reducer(s, { type: "speed", uid: s.clips[1]!.uid, speed: 2 }); // 2 s long, starts at 10
    expect(clipStart(s.clips, 1)).toBe(10);
    const loc = locate(s.clips, 11)!;
    expect(loc.index).toBe(1);
    expect(loc.sourceS).toBeCloseTo(3);
    expect(outputTimeOf(s.clips, 1, 3)).toBeCloseTo(11);
    expect(locate(s.clips, 12)!.index).toBe(2);
    expect(locate(s.clips, 999)!.index).toBe(2);
    expect(locate([], 1)).toBeNull();
  });
});

describe("texts, sound, misc", () => {
  it("adds text at the playhead + 3 s and edits with clamping", () => {
    let s = reducer(three(), { type: "addText", at: 2 });
    const t = s.texts[0]!;
    expect([t.startS, t.endS]).toEqual([2, 5]);
    s = reducer(s, { type: "editText", uid: t.uid, patch: { text: "x".repeat(100), endS: 1 } });
    expect(s.texts[0]!.text).toHaveLength(80);
    expect(s.texts[0]!.endS).toBeGreaterThan(s.texts[0]!.startS);
    expect(reducer(s, { type: "deleteText", uid: t.uid }).texts).toEqual([]);
  });
  it("sound set/patch/clear and volume clamp", () => {
    let s = reducer(three(), { type: "setSound", sound: { soundId: "s1", name: "Beat", durationS: 30 } });
    s = reducer(s, { type: "patchSound", patch: { volume: 9, offsetS: -3 } });
    expect(s.sound).toMatchObject({ volume: 1.5, offsetS: 0 });
    expect(reducer(s, { type: "setSound", sound: null }).sound).toBeNull();
    expect(reducer(s, { type: "originalVolume", volume: 5 }).originalVolume).toBe(1.5);
  });
  it("builds the EDL: drops empty/late texts, clamps ends and cover", () => {
    let s = three();
    s = reducer(s, { type: "addText", at: 1 });
    s = reducer(s, { type: "editText", uid: s.texts[0]!.uid, patch: { text: " Hi ", endS: 99 } });
    s = reducer(s, { type: "addText", at: 2 });
    s = reducer(s, { type: "addText", at: 50 });
    s = reducer(s, { type: "editText", uid: s.texts[2]!.uid, patch: { text: "late" } });
    s = reducer(s, { type: "cover", t: 500 });
    s = reducer(s, { type: "fit", fit: "fit" });
    const e = toEdl(s);
    expect(e.texts).toEqual([{ text: "Hi", startS: 1, endS: 20, position: "center", style: "bold", x: 0.5, y: 0.5 }]);
    expect(e.coverS).toBe(19.9);
    expect(e.fit).toBe("fit");
    expect(e.clips[0]).toEqual({ mediaId: "a", inS: 0, outS: 10, speed: 1 });
  });
  it("problems by duration", () => {
    expect(problems(initialState())).toHaveLength(1);
    expect(problems(run([{ type: "addClip", mediaId: "a", name: "A", durationS: 2 }]))).toHaveLength(1);
    expect(problems(three())).toEqual([]);
    let s = initialState();
    for (let i = 0; i < 10; i++) s = reducer(s, { type: "addClip", mediaId: "m", name: "x", durationS: 10 });
    expect(problems(s)).toHaveLength(1);
  });
  it("activeTexts, fmtTime", () => {
    const s = reducer(reducer(three(), { type: "addText", at: 1 }), { type: "addText", at: 1 });
    const id = s.texts[0]!.uid;
    const e = reducer(s, { type: "editText", uid: id, patch: { text: "a" } });
    expect(activeTexts(e.texts, 2).map((t) => t.text)).toEqual(["a"]);
    expect(activeTexts(e.texts, 4)).toEqual([]);
    expect(fmtTime(67.25)).toBe("1:07.3");
  });
  it("restores a saved project minus missing media", () => {
    const s = three();
    const r = restore(JSON.parse(JSON.stringify(s)), new Set(["a", "c"]), new Set());
    expect(r!.clips.map((c) => c.mediaId)).toEqual(["a", "c"]);
    expect(restore("nope", new Set(), new Set())).toBeNull();
  });
});

describe("text v2 (F25)", () => {
  it("clamps x/y/size, duplicates with an offset, and keeps old texts valid", () => {
    let s = reducer(three(), { type: "addText", at: 0 });
    const id = s.texts[0]!.uid;
    expect(nextUid(s, "t")).toBe(`t${s.seq + 1}`);
    s = reducer(s, { type: "editText", uid: id, patch: { x: 3, y: -1, size: 0.9, color: "#FFD60A", bg: "outline", align: "left" } });
    expect(s.texts[0]).toMatchObject({ x: 1, y: 0, size: 0.16, color: "#FFD60A", bg: "outline", align: "left" });
    s = reducer(s, { type: "editText", uid: id, patch: { size: 0.001, y: 0.5 } });
    expect(s.texts[0]!.size).toBe(0.03);
    const before = s.seq;
    s = reducer(s, { type: "duplicateText", uid: id });
    expect(s.texts).toHaveLength(2);
    expect(s.texts[1]).toMatchObject({ uid: `t${before + 1}`, y: 0.56, color: "#FFD60A" });
    expect(reducer(s, { type: "duplicateText", uid: "nope" })).toBe(s);
  });
  it("toEdl carries the v2 fields but never the editor uid; restore accepts old texts", () => {
    let s = reducer(three(), { type: "addText", at: 0 });
    s = reducer(s, { type: "editText", uid: s.texts[0]!.uid, patch: { text: "A\nB", size: 0.1, bgColor: "#000000", bg: "box" } });
    const e = toEdl(s).texts[0]!;
    expect(e).toMatchObject({ text: "A\nB", size: 0.1, bg: "box", bgColor: "#000000", x: 0.5 });
    expect("uid" in e).toBe(false);
    const old = { clips: [{ uid: "c1", mediaId: "a", name: "A", durationS: 5, inS: 0, outS: 5, speed: 1 }], texts: [{ uid: "t1", text: "old", startS: 0, endS: 2, position: "top", style: "plain" }] };
    const r = restore(old, new Set(["a"]), new Set());
    expect(r?.texts[0]).toMatchObject({ text: "old", position: "top" });
    expect(toEdl(r!).texts[0]).toEqual({ text: "old", startS: 0, endS: 2, position: "top", style: "plain" });
  });
});

describe("stateFromEdl (Edit in Studio opens an auto edit)", () => {
  const clips = [
    { mediaId: "a", name: "A", durationS: 10 },
    { mediaId: "b", name: "B", durationS: 6 },
  ];
  const sounds = [{ id: "s1", name: "Beat", durationS: 30 }];
  const edl = {
    v: 1 as const,
    fit: "fit" as const,
    clips: [
      { mediaId: "a", inS: 1, outS: 2.5, speed: 1 as const },
      { mediaId: "gone", inS: 0, outS: 2, speed: 1 as const },
      { mediaId: "b", inS: 4, outS: 99, speed: 1.25 as const },
    ],
    texts: [{ text: "Hook", startS: 0, endS: 2.5, position: "top" as const, style: "bold" as const }],
    sound: { soundId: "s1", offsetS: 3, volume: 0.8 },
    originalVolume: 0.15,
    coverS: 1,
  };
  it("maps pieces, drops missing sources, clamps out points, keeps text and sound", () => {
    const { state, dropped } = stateFromEdl(edl, clips, sounds);
    expect(dropped).toBe(1);
    expect(state.clips.map((c) => [c.mediaId, c.inS, c.outS, c.speed])).toEqual([["a", 1, 2.5, 1], ["b", 4, 6, 1.25]]);
    expect(state.texts).toHaveLength(1);
    expect(state.sound).toMatchObject({ soundId: "s1", offsetS: 3, volume: 0.8, name: "Beat" });
    expect(state).toMatchObject({ fit: "fit", originalVolume: 0.15, coverS: 1 });
    expect(new Set([...state.clips.map((c) => c.uid), ...state.texts.map((t) => t.uid)]).size).toBe(3);
    expect(nextUid(state, "c")).toBe(`c${state.seq + 1}`);
  });
  it("drops the sound when it was removed, and round-trips through toEdl", () => {
    const { state } = stateFromEdl(edl, clips, []);
    expect(state.sound).toBeNull();
    expect(toEdl(state).clips).toHaveLength(2);
  });
  it("opens a 40-piece edit whole", () => {
    const many = { ...edl, clips: Array.from({ length: 40 }, (_, i) => ({ mediaId: "a", inS: i * 0.2, outS: i * 0.2 + 0.2 + 0.1, speed: 1 as const })) };
    expect(stateFromEdl(many, clips, sounds).state.clips).toHaveLength(40);
  });
});

describe("F33: long takes, grade, audio, many texts", () => {
  const clips = [{ mediaId: "m1", name: "a", durationS: 200 }];
  const text = (i: number) => ({ text: `${i} – CHEST`, startS: i, endS: i + 1, position: "center" as const, style: "bold" as const });
  const edl = (over: Record<string, unknown> = {}) => ({ v: 1 as const, fit: "fill" as const, clips: [{ mediaId: "m1", inS: 0, outS: 120, speed: 1 as const }], texts: [], sound: null, originalVolume: 1, coverS: null, ...over });

  it("a new project keeps 10 texts and 90 s", () => {
    let s: EditorState = { ...initialState(), clips: [{ uid: "c1", mediaId: "m1", name: "a", durationS: 200, inS: 0, outS: 120, speed: 1 }] };
    for (let i = 0; i < 12; i++) s = reducer(s, { type: "addText", at: 0 });
    expect(s.texts).toHaveLength(10);
    expect(problems(s)).toEqual(["Trim it to 90 seconds or less (now 120.0)."]);
  });

  it("a long EDL allows 60 texts and 180 s, and toEdl hands grade / long / audio back untouched", () => {
    const { state } = stateFromEdl(edl({ long: true, grade: "moody", audio: "voice" }) as never, clips, []);
    expect(state.long).toBe(true);
    expect(problems(state)).toEqual([]);
    let s = state;
    for (let i = 0; i < 70; i++) s = reducer(s, { type: "addText", at: 0 });
    expect(s.texts).toHaveLength(60);
    const out = toEdl({ ...s, texts: s.texts.map((t) => ({ ...t, text: "x" })) });
    expect(out).toMatchObject({ long: true, grade: "moody", audio: "voice" });
    expect(problems({ ...state, clips: [{ ...state.clips[0]!, outS: 190 }] })).toEqual(["Trim it to 180 seconds or less (now 190.0)."]);
  });

  it("an EDL without the F33 fields reads and writes back exactly as before", () => {
    const { state } = stateFromEdl(edl() as never, clips, []);
    expect(state).not.toHaveProperty("long");
    expect(toEdl(state)).not.toHaveProperty("grade");
    expect(toEdl(state)).not.toHaveProperty("long");
    expect(toEdl(state)).not.toHaveProperty("audio");
  });

  it("opening a split breakdown keeps all its texts (not just the first 10)", () => {
    const { state } = stateFromEdl(edl({ texts: Array.from({ length: 34 }, (_, i) => text(i % 20)), clips: [{ mediaId: "m1", inS: 0, outS: 30, speed: 1 }] }) as never, clips, []);
    expect(state.texts).toHaveLength(34);
    expect(toEdl(state).texts).toHaveLength(34);
    expect(reducer(state, { type: "addText", at: 1 }).texts).toHaveLength(35);
    expect(restore(JSON.parse(JSON.stringify(state)), new Set(["m1"]), new Set())!.maxTexts).toBe(60);
  });
});
