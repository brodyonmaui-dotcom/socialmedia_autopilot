import { describe, expect, it } from "vitest";
import { discardLabels } from "@autopilot/media/src/feedback.js";
import { charCount, DISCARD_REASONS, REDO_CHIPS, REDO_MAX_CHARS, redoNote, toggleChip } from "../redo.js";

describe("Redo sheet helpers (F31)", () => {
  it("the eight chips, ≤ 2,000 characters", () => {
    expect(REDO_CHIPS.map((c) => c.label)).toEqual(["Show actual reps", "Less walking between machines", "Faster cuts", "Slower cuts", "No text", "Different song", "Shorter", "Longer"]);
    expect(REDO_MAX_CHARS).toBe(2000);
  });

  it("toggleChip keeps the sheet's order; charCount shows only once typing starts", () => {
    expect(toggleChip(["faster"], "reps", REDO_CHIPS)).toEqual(["reps", "faster"]);
    expect(toggleChip(["reps", "faster"], "reps", REDO_CHIPS)).toEqual(["faster"]);
    expect(toggleChip(["sound"], "lighting", DISCARD_REASONS)).toEqual(["lighting", "sound"]);
    expect(discardLabels(["sound", "lighting", "made-up"])).toEqual(["Bad lighting", "Wrong sound"]);
    expect(discardLabels(undefined)).toEqual([]);
    expect(charCount("")).toBeNull();
    expect(charCount("abc")).toBe("3/2000");
  });

  it("redoNote: what changes, whether it's remembered, and why something couldn't be done", () => {
    expect(redoNote({ existing: false, remembered: true, summary: ["Only moments where you're doing reps", "Shot length: 1–2.2 s → 0.7–1.54 s"] })).toBe(
      "Making a new version. It shows up here when it's done. Changes: Only moments where you're doing reps · Shot length: 1–2.2 s → 0.7–1.54 s. Future edits will remember this.",
    );
    expect(redoNote({ existing: false, remembered: false, summary: [], notes: ["There's only one sound in Sounds. Add another one to switch songs."] })).toBe(
      "Making a new version. It shows up here when it's done. There's only one sound in Sounds. Add another one to switch songs.",
    );
    expect(redoNote({ existing: true, remembered: false, summary: ["x"] })).toMatch(/already being made/);
  });
});
