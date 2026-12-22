import { describe, expect, it } from "vitest";
import {
  applyStyleChanges,
  DEFAULT_EDITOR_RULES,
  FEEDBACK_CHIPS,
  interpretationSummary,
  interpretChips,
  interpretFeedbackFallback,
  keywordChips,
  mergeRules,
  parseEditorRules,
  parseFeedbackInput,
  removeRule,
  rulesOrDefault,
  rulesSentences,
  styleToRemember,
  type EditorRules,
  type FeedbackInput,
} from "../feedback.js";
import { DEFAULT_STYLES, parseStyle, type EditStyle } from "../style.js";

const S1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const S2 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
const S3 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3";
const W: EditStyle = DEFAULT_STYLES.workout;
const input = (o: Partial<FeedbackInput> = {}): FeedbackInput => ({
  feedback: "",
  chips: [],
  style: W,
  rules: DEFAULT_EDITOR_RULES,
  type: "workout",
  context: { soundIds: [S1, S2, S3], currentSoundId: S2, durationS: 24 },
  ...o,
});

describe("feedback chips → changes (the fallback, one chip at a time)", () => {
  it("there are the eight chips from the spec", () => {
    expect(FEEDBACK_CHIPS.map((c) => c.label)).toEqual([
      "Show actual reps",
      "Less walking between machines",
      "Faster cuts",
      "Slower cuts",
      "No text",
      "Different song",
      "Shorter",
      "Longer",
    ]);
  });

  it("Show actual reps → requireReps", () => {
    expect(interpretChips(input({ chips: ["reps"] }))).toEqual({ styleChanges: {}, rules: { requireReps: true }, note: "" });
  });

  it("Less walking between machines → avoidTransitions", () => {
    expect(interpretChips(input({ chips: ["less-walking"] }))).toEqual({ styleChanges: {}, rules: { avoidTransitions: true }, note: "" });
  });

  it("Faster cuts → shorter shots; Slower cuts → longer shots (inside the bounds)", () => {
    expect(interpretChips(input({ chips: ["faster"] })).styleChanges).toEqual({ shotS: [0.7, 1.54] });
    expect(interpretChips(input({ chips: ["slower"] })).styleChanges).toEqual({ shotS: [1.4, 3.08] });
    const tight = { ...W, shotS: [0.4, 0.5] as [number, number] };
    expect(interpretChips(input({ chips: ["faster"], style: tight })).styleChanges).toEqual({ shotS: [0.4, 0.4] });
    expect(interpretChips(input({ chips: ["faster", "slower"] }))).toMatchObject({ styleChanges: {}, skipped: [expect.stringMatching(/cancel out/)] });
  });

  it("No text → the hook goes off (nothing when it already is)", () => {
    expect(interpretChips(input({ chips: ["no-text"] })).styleChanges).toEqual({ hookText: { ...W.hookText, on: false } });
    expect(interpretChips(input({ chips: ["no-text"], style: { ...W, hookText: { ...W.hookText, on: false } } })).styleChanges).toEqual({});
  });

  it("Different song → the next sound in Sounds (wraps); one sound or in-app music says why not", () => {
    expect(interpretChips(input({ chips: ["different-song"] })).styleChanges).toEqual({ music: { mode: "library", soundId: S3, volume: 0.8 } });
    expect(interpretChips(input({ chips: ["different-song"], context: { soundIds: [S1, S2, S3], currentSoundId: S3 } })).styleChanges.music).toMatchObject({ soundId: S1 });
    expect(interpretChips(input({ chips: ["different-song"], context: { soundIds: [S1] } }))).toMatchObject({ styleChanges: {}, skipped: [expect.stringMatching(/only one sound/)] });
    expect(interpretChips(input({ chips: ["different-song"], style: { ...W, music: { mode: "in-app" } } }))).toMatchObject({ styleChanges: {}, skipped: [expect.stringMatching(/TikTok/)] });
  });

  it("Shorter / Longer → lengthS relative to this edit's length, inside 5–60 s", () => {
    expect(interpretChips(input({ chips: ["shorter"] })).styleChanges).toEqual({ lengthS: [12.5, 18] });
    expect(interpretChips(input({ chips: ["longer"] })).styleChanges).toEqual({ lengthS: [31, 43.5] });
    const P = DEFAULT_STYLES.physique;
    expect(interpretChips(input({ chips: ["shorter"], style: P, type: "physique", context: { durationS: 9 } })).styleChanges).toEqual({ lengthS: [5, 7] });
    expect(interpretChips(input({ chips: ["longer"], style: { ...W, lengthS: [50, 60] }, context: { durationS: 58 } })).styleChanges).toEqual({ lengthS: [60, 60] });
    expect(interpretChips(input({ chips: ["shorter", "longer"] })).styleChanges).toEqual({});
  });

  it("every chip's result applies inside the bounds", () => {
    for (const c of FEEDBACK_CHIPS) {
      const r = interpretChips(input({ chips: [c.id] }));
      expect(parseStyle(applyStyleChanges(W, r.styleChanges)).ok, c.id).toBe(true);
    }
  });

  it("chips already in the rules change nothing; unknown chips are ignored", () => {
    const on: EditorRules = { ...DEFAULT_EDITOR_RULES, requireReps: true };
    expect(interpretChips(input({ chips: ["reps", "bogus"], rules: on }))).toEqual({ styleChanges: {}, rules: {}, note: "" });
  });
});

describe("keyword fallback (no AI)", () => {
  it("plain words map onto the chips", () => {
    expect(keywordChips("show me actually doing reps, not walking between machines")).toEqual(["reps", "less-walking"]);
    expect(keywordChips("faster cuts please")).toEqual(["faster"]);
    expect(keywordChips("way too choppy")).toEqual(["slower"]);
    expect(keywordChips("no text this time")).toEqual(["no-text"]);
    expect(keywordChips("different song")).toEqual(["different-song"]);
    expect(keywordChips("make it shorter")).toEqual(["shorter"]);
    expect(keywordChips("a bit longer")).toEqual(["longer"]);
    expect(keywordChips("longer shots")).toEqual(["slower"]);
    expect(keywordChips("walking lunges look great")).toEqual([]);
  });

  it("keywords and chips combine; the text becomes the note", () => {
    const r = interpretFeedbackFallback(input({ feedback: "  Show the reps,   not me walking  ", chips: ["no-text"] }));
    expect(r.rules).toEqual({ requireReps: true, avoidTransitions: true });
    expect(r.styleChanges).toEqual({ hookText: { ...W.hookText, on: false } });
    expect(r.note).toBe("Show the reps, not me walking");
  });
});

describe("editor rules", () => {
  it("parse: defaults, bounds, plain errors", () => {
    expect(parseEditorRules({})).toEqual({ ok: true, rules: DEFAULT_EDITOR_RULES });
    expect(parseEditorRules({ minRepWindowS: 7 })).toMatchObject({ ok: false, error: expect.stringMatching(/1 to 6 seconds/) });
    expect(parseEditorRules({ notes: Array(21).fill("x") })).toMatchObject({ ok: false });
    expect(parseEditorRules({ avoidSourceIds: ["nope"] })).toMatchObject({ ok: false });
    expect(rulesOrDefault("{bad")).toEqual(DEFAULT_EDITOR_RULES);
  });

  it("merge: booleans replace, clips add (≤ 200), notes append once (last 20)", () => {
    const base: EditorRules = { ...DEFAULT_EDITOR_RULES, notes: Array.from({ length: 20 }, (_, i) => `n${i}`) };
    const m = mergeRules(base, { requireReps: true, minRepWindowS: 9, avoidSourceIds: [S1.toUpperCase()] }, "Less walking please");
    expect(m).toMatchObject({ requireReps: true, avoidTransitions: false, minRepWindowS: 6, avoidSourceIds: [S1] });
    expect(m.notes).toHaveLength(20);
    expect(m.notes[19]).toBe("Less walking please");
    expect(mergeRules(m, {}, "less walking PLEASE").notes).toEqual(m.notes);
    expect(parseEditorRules(m).ok).toBe(true);
  });

  it("sentences and removal: each rule and note can go; unknown keys change nothing", () => {
    const r: EditorRules = { requireReps: true, avoidTransitions: true, minRepWindowS: 3, avoidSourceIds: [S1, S2], notes: ["Show the reps"] };
    const s = rulesSentences(r);
    expect(s.map((x) => x.key)).toEqual(["requireReps", "avoidTransitions", "minRepWindowS", "avoidSourceIds", "note:0"]);
    expect(s.map((x) => x.text).join(" ")).toMatch(/doing reps.*walking.*3 seconds.*2 clips.*Show the reps/);
    expect(removeRule(r, "requireReps").requireReps).toBe(false);
    expect(removeRule(r, "note:0").notes).toEqual([]);
    expect(removeRule(r, "avoidSourceIds").avoidSourceIds).toEqual([]);
    expect(removeRule(r, "bogus")).toEqual(r);
    expect(rulesSentences(DEFAULT_EDITOR_RULES)).toEqual([]);
  });
});

describe("applying and remembering", () => {
  it("an out-of-bounds change leaves the style exactly as it was", () => {
    expect(applyStyleChanges(W, { shotS: [0.1, 0.2] })).toBe(W);
    expect(applyStyleChanges(W, { maxClips: 99 })).toBe(W);
    expect(applyStyleChanges(W, { maxClips: 5 })).toMatchObject({ maxClips: 5 });
  });

  it("Remember keeps 'any of my sounds' when the redo only switched songs", () => {
    const redo = applyStyleChanges(W, { music: { mode: "library", soundId: S2, volume: 0.8 } });
    expect(styleToRemember(W, redo).music).toEqual({ mode: "library", soundId: null, volume: 0.8 });
    const pinned = { ...W, music: { mode: "library" as const, soundId: S1, volume: 0.8 } };
    expect(styleToRemember(pinned, redo).music).toMatchObject({ soundId: S2 });
  });

  it("summary in plain words; input checks", () => {
    const i = interpretChips(input({ chips: ["reps", "faster"] }));
    expect(interpretationSummary(W, DEFAULT_EDITOR_RULES, i)).toEqual(["Shot length: 1–2.2 s → 0.7–1.54 s", "Only moments where you're doing reps"]);
    expect(parseFeedbackInput({ feedback: "x".repeat(2001) })).toMatchObject({ ok: false });
    expect(parseFeedbackInput({ feedback: " ok ", chips: ["reps", "reps", "nope", 3] })).toEqual({ ok: true, feedback: "ok", chips: ["reps"] });
  });
});
