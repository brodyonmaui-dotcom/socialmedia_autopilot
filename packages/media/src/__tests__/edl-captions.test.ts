import { describe, expect, it } from "vitest";
import { captionLines, edlGraph, joinFade, parseEdl, type CaptionWord, type Edl } from "../edl.js";

const id = "00000000-0000-4000-8000-000000000001";
const raw = (over: object = {}) => ({ v: 1, fit: "fill", clips: [{ mediaId: id, inS: 0, outS: 10, speed: 1 }], texts: [], sound: null, originalVolume: 1, coverS: 1, ...over });
const words: CaptionWord[] = [["You", 0, 0.2], ["can't", 0.2, 0.5], ["kill", 0.5, 0.8], ["beliefs,", 0.8, 1.2], ["right?", 1.2, 1.5], ["So", 1.6, 1.8], ["listen.", 3, 3.4]];

describe("captions", () => {
  it("lines of at most three words; a pause or the end of a sentence starts a new one; commas and full stops aren't drawn", () => {
    expect(captionLines({ words }).map((l) => l.words.map((w) => w.text).join(" "))).toEqual(["You can't kill", "beliefs right?", "So", "listen"]);
  });
  it("a line is centred as a whole and stays until the next one, or half a second after the last word", () => {
    const [a, b, c] = captionLines({ words });
    expect([a!.startS, a!.endS]).toEqual([0, 0.8]);
    expect([b!.endS, c!.endS]).toEqual([1.6, 2.3]);
    expect(a!.words[0]!.x).toBeGreaterThan(100);
    expect(a!.words.map((w) => w.x)).toEqual([...a!.words.map((w) => w.x)].sort((x, y) => x - y));
  });
  it("one very long word shrinks to fit", () => {
    const [l] = captionLines({ words: [["Wwwwwwwwwwwwwwwwwwwwwwwww", 0, 1]] });
    expect(l!.px).toBeLessThan(82);
    expect(l!.words[0]!.x).toBeGreaterThanOrEqual(80);
  });
  it("are read back as they were, and refused when a word or its time is off", () => {
    const p = parseEdl(raw({ captions: { words, y: 0.7 } }));
    expect(p.ok && p.edl.captions).toEqual({ words, y: 0.7 });
    const bad = (w: unknown) => parseEdl(raw({ captions: { words: w } })).ok;
    expect([bad([]), bad([["two words", 0, 1]]), bad([["a", 1, 0.5]]), bad([["a", 11, 12]]), bad([["a", 2, 3], ["b", 1, 2]]), bad([["a\u0007", 0, 1]])]).toEqual(Array(6).fill(false));
    expect(parseEdl(raw()).ok && "captions" in (parseEdl(raw()) as { edl: Edl }).edl).toBe(false);
  });
  it("drawn one word at a time from the moment it's said, special characters escaped", () => {
    const p = parseEdl(raw({ captions: { words: [["can't", 1, 1.4], ["50%,", 1.4, 2]] } }));
    const v = edlGraph((p as { edl: Edl }).edl, { clipPaths: ["a.mp4"], fontPath: "/f.ttf" }).video.join(";");
    expect(v.match(/drawtext=/g)).toHaveLength(2);
    expect(v).toContain("enable='gte(t,1.4)*lt(t,2.5)'");
    expect(v).toContain("-ascent");
  });
});

describe("joins in a talking video", () => {
  it("10 ms of fade at each join, none at the start and end, none without the voice treatment", () => {
    const e = { audio: "voice" as const, clips: [0, 5].map((s) => ({ mediaId: id, inS: s, outS: s + 3, speed: 1 as const })) };
    expect([joinFade(e, 0), joinFade(e, 1)]).toEqual([",afade=t=out:st=2.99:d=0.01", ",afade=t=in:st=0:d=0.01"]);
    expect(joinFade({ clips: e.clips }, 0)).toBe("");
  });
});
