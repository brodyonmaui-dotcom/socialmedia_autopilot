import { describe, expect, it } from "vitest";
import { loudnessLines, soundLine } from "../listen.js";

describe("a sound, for an editor who can't hear it", () => {
  it("draws the loudness, 30 seconds a line, against its own loudest second", () => {
    const quietThenLoud = [...Array(31).fill(-40), ...Array(10).fill(-10)];
    const [first, second] = loudnessLines(quietThenLoud);
    expect(first).toBe(`0:00 ${"▁".repeat(30)}`);
    expect(second).toBe(`0:30 ▁${"█".repeat(10)}`);
    expect(loudnessLines([-22, -10])[0]).toBe("0:00 ▅█");
  });

  it("one line: his choice and words first, or that nobody has listened yet", () => {
    const base = { id: "a", name: "Drums", use: "any", durationS: null, bpm: null, dropS: null, lufs: null, wpm: null, his: "", line: "", recentUses: 0 };
    expect(soundLine(base)).toBe('a "Drums" gym+talking, ?s, used 0x lately | NOT LISTENED TO YET');
    expect(soundLine({ ...base, use: "gym", durationS: 65.4, bpm: 140.4, dropS: 12.34, lufs: -9.1, wpm: 0, his: "From 0:45", line: "Builds, then hits hard", recentUses: 2 })).toBe(
      'a "Drums" gym only, 1:05, 140 bpm, drop 12.3s, -9.1 LUFS, 0 words/min, used 2x lately | HE SAYS: From 0:45 | Builds, then hits hard',
    );
  });
});
