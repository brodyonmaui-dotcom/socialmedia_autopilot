import { describe, expect, it } from "vitest";
import { initialState, reducer, type Action, type EClip, type EditorState } from "../editor-state.js";
import { canSplit, clipAt, clipsKey, editLength, END_EPS, initialPlayer, keySeek, playerReducer, playFailure, segments, soundDrift, soundPos, trackTime, type PlayerAction, type PlayerState } from "../player.js";

const edit = (acts: Action[], s: EditorState = initialState()) => acts.reduce(reducer, s);
/** Two 8 s clips (the Playwright fixtures), the second trimmed to 2..6. */
const two = () => {
  let s = edit([
    { type: "addClip", mediaId: "a", name: "A", durationS: 8 },
    { type: "addClip", mediaId: "b", name: "B", durationS: 8 },
  ]);
  s = reducer(s, { type: "trim", uid: s.clips[1]!.uid, inS: 2, outS: 6 });
  return s;
};
const run = (acts: PlayerAction[], p: PlayerState = initialPlayer()) => acts.reduce(playerReducer, p);
const synced = (clips: EClip[]) => run([{ type: "sync", clips }]);

describe("player: play / pause always work", () => {
  it("does nothing on an empty edit", () => {
    const p = synced([]);
    expect(p.target).toBeNull();
    expect(playerReducer(p, { type: "play", clips: [] }).playing).toBe(false);
  });
  it("plays from the start, pauses, resumes where it was", () => {
    const { clips } = two();
    let p = run([{ type: "sync", clips }, { type: "play", clips }]);
    expect(p).toMatchObject({ playing: true, t: 0, index: 0 });
    expect(p.target).toMatchObject({ mediaId: "a", sourceS: 0 });
    p = run([{ type: "tick", uid: clips[0]!.uid, sourceS: 3, clips }, { type: "pause" }], p);
    expect(p).toMatchObject({ playing: false, t: 3 });
    const seq = p.seq;
    p = playerReducer(p, { type: "toggle", clips });
    expect(p).toMatchObject({ playing: true, t: 3 });
    expect(p.seq).toBe(seq); // resume doesn't re-seek the video
  });
  it("after a scrub, play resumes from the scrubbed spot (the reported 'stuck' bug)", () => {
    const { clips } = two();
    let p = run([
      { type: "sync", clips },
      { type: "play", clips },
      { type: "scrubStart" },
      { type: "seek", t: 9, clips },
      { type: "seek", t: 10, clips },
      { type: "scrubEnd", clips },
    ]);
    // It was playing when the finger went down, so it plays on from 10 s (clip 2, source 4 s).
    expect(p).toMatchObject({ playing: true, scrubbing: false, t: 10, index: 1 });
    expect(p.target).toMatchObject({ mediaId: "b", sourceS: 4 });
    p = run([{ type: "pause" }, { type: "scrubStart" }, { type: "seek", t: 2, clips }, { type: "scrubEnd", clips }], p);
    expect(p.playing).toBe(false); // paused before the scrub: stays paused
    p = playerReducer(p, { type: "toggle", clips });
    expect(p).toMatchObject({ playing: true, t: 2, index: 0 });
  });
  it("ignores ticks while scrubbing and ticks from a clip it already left", () => {
    const { clips } = two();
    let p = run([{ type: "sync", clips }, { type: "play", clips }, { type: "scrubStart" }]);
    expect(playerReducer(p, { type: "tick", uid: clips[0]!.uid, sourceS: 5, clips })).toBe(p);
    p = run([{ type: "seek", t: 9, clips }, { type: "scrubEnd", clips }], p);
    expect(playerReducer(p, { type: "tick", uid: clips[0]!.uid, sourceS: 7.99, clips })).toBe(p);
  });
  it("scrubbing to the very end then play starts over", () => {
    const { clips } = two();
    const p = run([{ type: "sync", clips }, { type: "scrubStart" }, { type: "seek", t: 999, clips }, { type: "scrubEnd", clips }]);
    expect(p.t).toBe(editLength(clips));
    expect(p.target!.sourceS).toBeLessThan(clips[1]!.outS); // never parks the video past the out point
    expect(playerReducer(p, { type: "play", clips })).toMatchObject({ playing: true, t: 0, index: 0 });
  });
});

describe("player: clip boundaries", () => {
  it("moves to the next clip at the out point and stops at the end", () => {
    const { clips } = two();
    let p = run([{ type: "sync", clips }, { type: "play", clips }]);
    const seq = p.seq;
    p = playerReducer(p, { type: "tick", uid: clips[0]!.uid, sourceS: 8 - END_EPS / 2, clips });
    expect(p).toMatchObject({ index: 1, t: 8, playing: true });
    expect(p.target).toMatchObject({ mediaId: "b", sourceS: 2 });
    expect(p.seq).toBe(seq + 1);
    p = playerReducer(p, { type: "tick", uid: clips[1]!.uid, sourceS: 4, clips });
    expect(p.t).toBe(10);
    p = playerReducer(p, { type: "ended", uid: clips[1]!.uid, clips });
    expect(p).toMatchObject({ playing: false, t: 12 });
  });
  it("honours speed when mapping ticks to the playhead", () => {
    let s = two();
    s = reducer(s, { type: "speed", uid: s.clips[0]!.uid, speed: 2 });
    const p = run([{ type: "sync", clips: s.clips }, { type: "play", clips: s.clips }, { type: "tick", uid: s.clips[0]!.uid, sourceS: 4, clips: s.clips }]);
    expect(p.t).toBe(2);
    expect(p.target!.speed).toBe(2);
  });
});

describe("player: edits under the playhead", () => {
  it("a trim keeps the time and re-places the video", () => {
    let s = two();
    let p = run([{ type: "sync", clips: s.clips }, { type: "seek", t: 5, clips: s.clips }]);
    s = reducer(s, { type: "trim", uid: s.clips[0]!.uid, inS: 1, outS: 4 });
    p = playerReducer(p, { type: "sync", clips: s.clips });
    // 5 s now falls in clip 2 (clip 1 is 3 s long): source 2 + 2 = 4.
    expect(p).toMatchObject({ t: 5, index: 1 });
    expect(p.target).toMatchObject({ mediaId: "b", sourceS: 4 });
  });
  it("a shorter edit clamps the playhead; removing every clip stops playback", () => {
    let s = two();
    let p = run([{ type: "sync", clips: s.clips }, { type: "play", clips: s.clips }, { type: "seek", t: 11, clips: s.clips }]);
    s = reducer(s, { type: "removeClip", uid: s.clips[1]!.uid });
    p = playerReducer(p, { type: "sync", clips: s.clips });
    expect(p).toMatchObject({ t: 8, index: 0, playing: true });
    s = reducer(s, { type: "removeClip", uid: s.clips[0]!.uid });
    p = playerReducer(p, { type: "sync", clips: s.clips });
    expect(p).toMatchObject({ playing: false, target: null, index: -1, t: 0 });
  });
  it("only clip cut/identity changes the sync key", () => {
    const s = two();
    const withText = reducer(reducer(s, { type: "addText", at: 0 }), { type: "fit", fit: "fit" });
    expect(clipsKey(withText.clips)).toBe(clipsKey(s.clips));
    expect(clipsKey(reducer(s, { type: "speed", uid: s.clips[0]!.uid, speed: 2 }).clips)).not.toBe(clipsKey(s.clips));
  });
});

describe("player: refusals and errors", () => {
  it("a blocked play() or a load error stops playback; the next play clears the error", () => {
    const { clips } = two();
    let p = run([{ type: "sync", clips }, { type: "play", clips }, { type: "blocked" }]);
    expect(p.playing).toBe(false);
    p = run([{ type: "play", clips }, { type: "error", message: "x" }], p);
    expect(p).toMatchObject({ playing: false, error: "x" });
    expect(playerReducer(p, { type: "play", clips })).toMatchObject({ playing: true, error: null });
    expect(playerReducer(p, { type: "seek", t: 1, clips })).toMatchObject({ playing: false, error: null }); // a seek reloads too
  });
  it("classifies play() rejections", () => {
    expect(playFailure("AbortError")).toBe("ignore");
    expect(playFailure("NotAllowedError")).toBe("blocked");
    expect(playFailure("NotSupportedError")).toBe("error");
    expect(playFailure(undefined)).toBe("error");
  });
});

describe("sound position", () => {
  it("reads from the offset and loops like the export", () => {
    expect(soundPos(2, 3, 30)).toBe(5);
    expect(soundPos(2, 12, 10)).toBe(4);
    expect(soundPos(0, 5, null)).toBe(5);
    expect(soundPos(1, 2, Number.NaN)).toBe(3);
  });
  it("treats a wrap-around as close", () => {
    expect(soundDrift(9.95, 0.05, 10)).toBeCloseTo(0.1);
    expect(soundDrift(3, 5, 10)).toBe(2);
    expect(soundDrift(3, 5, null)).toBe(2);
  });
});

describe("timeline maths", () => {
  it("pointer x to time, segments, keys, clip under a time", () => {
    const { clips } = two();
    expect(trackTime(150, 50, 200, 12)).toBe(6);
    expect(trackTime(0, 50, 200, 12)).toBe(0);
    expect(trackTime(999, 50, 200, 12)).toBe(12);
    expect(trackTime(10, 0, 0, 12)).toBe(0);
    const segs = segments(clips);
    expect(segs.map((x) => Math.round(x.widthPct))).toEqual([67, 33]);
    expect(segs[1]!.startPct).toBeCloseTo(66.67, 1);
    expect(keySeek("ArrowRight", false, 1, 12)).toBe(1.1);
    expect(keySeek("ArrowLeft", true, 0.5, 12)).toBe(0);
    expect(keySeek("End", false, 1, 12)).toBe(12);
    expect(keySeek("a", false, 1, 12)).toBeNull();
    expect(clipAt(clips, 9)).toBe(clips[1]!.uid);
    expect(clipAt([], 1)).toBeNull();
  });
  it("split only inside the given clip, away from its edges", () => {
    const s = two();
    expect(canSplit(s, 4, s.clips[0]!.uid)).toBe(true);
    expect(canSplit(s, 4, s.clips[1]!.uid)).toBe(false);
    expect(canSplit(s, 0.1, s.clips[0]!.uid)).toBe(false);
  });
});
