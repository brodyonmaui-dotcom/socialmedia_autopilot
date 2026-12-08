import { describe, expect, it } from "vitest";
import { pickSound, soundNeedFor, type SoundOption } from "../sound-pick.js";

/**
 * "Any sound" (2026-12-08): the job used to take a seeded random pick from every sound, so the same song could come
 * back edit after edit and a 10 s sound would loop under a 40 s day breakdown. pickSound rotates through the library,
 * keeps to sounds long enough for the edit, and leans to the template's musical need (a drop for a gym edit).
 */
const s = (id: string, o: Partial<SoundOption> = {}): SoundOption => ({ id, durationS: 60, hasDrop: null, beats: null, ...o });
const lib = ["a", "b", "c", "d", "e"].map((id) => s(id));

describe("pickSound", () => {
  it("no sounds → null; one sound → that one, even if it was just used", () => {
    expect(pickSound({ sounds: [], recent: [], seed: 1 })).toBeNull();
    expect(pickSound({ sounds: [s("a")], recent: ["a", "a"], seed: 1 })).toBe("a");
  });

  it("never the sound used last while another is available, whatever the seed", () => {
    for (let seed = 1; seed <= 40; seed++) expect(pickSound({ sounds: [s("a"), s("b")], recent: ["a"], seed })).toBe("b");
  });

  it("unused sounds first, then the least recently used", () => {
    for (let seed = 1; seed <= 30; seed++) expect(["d", "e"]).toContain(pickSound({ sounds: lib, recent: ["a", "b", "c"], seed }));
    for (let seed = 1; seed <= 30; seed++) expect(pickSound({ sounds: lib, recent: ["e", "d", "c", "b", "a"], seed })).toBe("a");
  });

  it("rotates: 10 edits over 5 sounds use each exactly twice, never the same one twice in a row", () => {
    const recent: string[] = [];
    for (let i = 0; i < 10; i++) {
      const id = pickSound({ sounds: lib, recent, seed: 100 + i })!;
      if (recent.length) expect(id).not.toBe(recent[0]);
      recent.unshift(id);
    }
    const counts = Object.fromEntries(lib.map((x) => [x.id, recent.filter((r) => r === x.id).length]));
    expect(counts).toEqual({ a: 2, b: 2, c: 2, d: 2, e: 2 });
  });

  it("long enough for the edit: a sound that would loop is only used when nothing longer exists", () => {
    const sounds = [s("short", { durationS: 12 }), s("long", { durationS: 90 }), s("unknown", { durationS: null })];
    for (let seed = 1; seed <= 30; seed++) expect(["long", "unknown"]).toContain(pickSound({ sounds, recent: [], needS: 40, seed }));
    expect(pickSound({ sounds: [s("short", { durationS: 12 })], recent: [], needS: 40, seed: 1 })).toBe("short");
    // Rotation still applies among the ones that fit.
    expect(pickSound({ sounds, recent: ["long"], needS: 40, seed: 3 })).toBe("unknown");
  });

  it("leans to the template's need among equally fresh sounds: a measured drop for a gym edit, a beat grid for a montage", () => {
    const sounds = [s("flat", { hasDrop: false }), s("drop", { hasDrop: true }), s("grid", { beats: 120 })];
    for (let seed = 1; seed <= 30; seed++) expect(pickSound({ sounds, recent: [], want: "drop", seed })).toBe("drop");
    for (let seed = 1; seed <= 30; seed++) expect(pickSound({ sounds, recent: [], want: "beats", seed })).toBe("grid");
    // …but never at the cost of repeating the last one.
    for (let seed = 1; seed <= 30; seed++) expect(pickSound({ sounds, recent: ["drop"], want: "drop", seed })).not.toBe("drop");
  });

  it("is deterministic for a seed, independent of the input order, and varies across seeds among ties", () => {
    const a = pickSound({ sounds: lib, recent: [], seed: 7 });
    expect(pickSound({ sounds: [...lib].reverse(), recent: [], seed: 7 })).toBe(a);
    const seen = new Set(Array.from({ length: 40 }, (_, k) => pickSound({ sounds: lib, recent: [], seed: k + 1 })));
    expect(seen.size).toBeGreaterThanOrEqual(3);
  });

  it("each template's need: gym edit 12 s + a drop, day breakdown 35 s, split 25 s, montage beats only with beat sync, talking nothing", () => {
    expect(soundNeedFor("gym-edit")).toEqual({ needS: 12, want: "drop" });
    expect(soundNeedFor("day-breakdown")).toEqual({ needS: 35, want: null });
    expect(soundNeedFor("split-breakdown")).toEqual({ needS: 25, want: null });
    expect(soundNeedFor("montage", { beatSync: true })).toEqual({ needS: null, want: "beats" });
    expect(soundNeedFor("montage")).toEqual({ needS: null, want: null });
    expect(soundNeedFor("talking")).toEqual({ needS: null, want: null });
  });
});
